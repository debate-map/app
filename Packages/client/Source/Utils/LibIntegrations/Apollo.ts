import {setContext} from "@apollo/client/link/context";
import {GetServerURL, GetServerURL_Options} from "dm_common";
import {Client, createClient} from "graphql-ws";
import {store} from "Store";
import {CheckIfUserInfoTokenExpired, GetUserInfoJWTString, SendUserJWTToMGL} from "Utils/AutoRuns/UserInfoCheck.js";
import {RunInAction} from "web-vcore";
import {ApolloClient} from "@apollo/client/core";
import {gql} from "@apollo/client/core";
import {HttpLink} from "@apollo/client/link/http";
import {ApolloLink, from, split} from "@apollo/client/link";
import type {FetchResult} from "@apollo/client/link";
import {getMainDefinition} from "@apollo/client/utilities/index.js";
import {GraphQLWsLink} from "@apollo/client/link/subscriptions/index.js";
import {onError} from "@apollo/client/link/error/index.js";
import {VoidCache} from "./Apollo/VoidCache.js";

export function GetPageUrl_WithWebpackToK8sRetargeting() {
	const newUrl = new URL(window.location.href);
	// if on localhost, but one of the webpack ports, change the port to target the k8s entry-point (webpack knows nothing of the app-server)
	if (newUrl.hostname == "localhost" && (newUrl.port == "5101" || newUrl.port == "5131")) {
		newUrl.port = "5100";
	}
	return newUrl.href;
}

export function GetWebServerURL(subpath: string, preferredServerOrigin?: string, opts?: GetServerURL_Options) {
	opts = {...{claimedClientURL: preferredServerOrigin ?? window.location.origin, restrictToRecognizedHosts: false}, ...opts};
	return GetServerURL("web-server", subpath, opts);
}
export function GetAppServerURL(subpath: string, preferredServerOrigin?: string, opts?: GetServerURL_Options): string {
	opts = {...{claimedClientURL: preferredServerOrigin ?? GetPageUrl_WithWebpackToK8sRetargeting(), restrictToRecognizedHosts: false}, ...opts};
	// if we're trying to connect to the prod app-server, be consistent and just always use the OVH origin domain (we want to avoid reaching the Cloudflare proxy limit for websocket connections)
	if (DB == "prod") {
		return `https://9m2x1z.nodes.c1.or1.k8s.ovh.us/app-server/${subpath.slice(1)}`;
	}
	return GetServerURL("app-server", subpath, opts);
}
export function GetMonitorURL(subpath: string, preferredServerOrigin?: string, opts?: GetServerURL_Options): string {
	opts = {...{claimedClientURL: preferredServerOrigin ?? GetPageUrl_WithWebpackToK8sRetargeting(), restrictToRecognizedHosts: false}, ...opts};
	return GetServerURL("monitor", subpath, opts);
}

const GRAPHQL_URL = GetAppServerURL("/graphql");
// for graphql/websocket connections, bypass cloudflare-cdn (ie. debates.app) and connect directly to the server cluster (ie. debating.app)
// (the cdn is nice for caching the static files, but for live data transfer, it has no value -- so direct is better, eg. to avoid cloudflare's websocket timeouts)
//const GRAPHQL_URL = GetAppServerURL("/graphql", "debating.app");

let httpLink: HttpLink;
let wsClient: Client;
export let wsClient_connectCount = 0; // export, so can check with console command
let wsLink: GraphQLWsLink;
let link: ApolloLink;
let link_withErrorHandling: ApolloLink;
export let apolloClient: ApolloClient;

export function InitApollo() {
	httpLink = new HttpLink({
		uri: GRAPHQL_URL,
		// allows cookies to be sent with "graphql" calls (eg. for passing passportjs session-token with mutation/command calls)
		fetchOptions: {
			credentials: "include",
		},
	});

	let state: "disconnected" | "connecting" | "connected" = "disconnected";
	let activeSocket: WebSocket | null = null;
	let timer: number | null = null;
	let timerStartedAt = 0;
	let wakeRetry: (()=>void) | null = null;
	let skipNextRetryWait = false;
	let lastInitJWT: string | null = null;

	const clearTimer = ()=>{
		if (timer != null) { window.clearTimeout(timer); timer = null; }
		timerStartedAt = 0;
	};
	const terminateSocket = (fastRetry = false)=>{
		if (state == "disconnected") return;
		if (fastRetry) skipNextRetryWait = true;
		// detach onmessage before graphql-ws terminate() so late frames on the closing socket cannot affect the next attempt
		if (activeSocket) activeSocket.onmessage = null;
		wsClient.terminate();
	};
	const armTimer = (ms: number, reason: string)=>{
		clearTimer();
		timerStartedAt = Date.now();
		timer = window.setTimeout(()=>{
			timer = null;
			console.warn(`WebSocket ${reason} timed out; terminating stale socket.`);
			terminateSocket();
		}, ms);
	};
	const markDisconnected = (event?: {code?: number, reason?: string})=>{
		clearTimer();
		state = "disconnected";
		activeSocket = null;
		// count DC as part of reconnect process if there's been at least one prior DC, and state was known as disconnected just prior (the WS "disconnects" each time a reconnect attempt is made)
		const asPartOfRC = store.wvc.webSocketLastDCTime != null && !store.wvc.webSocketConnected;
		console.log(`WebSocket disconnected${asPartOfRC ? " (seemingly as part of reconnect)" : ""}.`, event ? `@code: ${event.code} @reason: ${event.reason}` : "(error)");
		RunInAction("wsClient.onDisconnected", ()=>{
			store.wvc.webSocketConnected = false;
			store.wvc.webSocketLastDCTime = Date.now();
		});
	};

	wsClient = createClient({
		url: GRAPHQL_URL.replace(/^http/, "ws"),
		lazy: false,
		connectionParams: ()=>{
			CheckIfUserInfoTokenExpired();
			lastInitJWT = GetUserInfoJWTString();
			return lastInitJWT ? {jwt: lastInitJWT} : {};
		},
		retryAttempts: Number.MAX_SAFE_INTEGER,
		// graphql-ws rejects browser WebSocket.onerror DOM Events as fatal by default (stopping all retries after sleep);
		// retry close events and DOM Events while keeping JS Error exceptions (InternalClientError/BadResponse) fatal
		shouldRetry: err=>!(err instanceof Error),
		retryWait: async retries=>{
			if (skipNextRetryWait) { skipNextRetryWait = false; return; }
			const delay = retries == 0
				? 200 + Math.random() * 300
				: Math.min(1000 * (2 ** Math.min(retries - 1, 4)), 10_000) + Math.random() * 500;
			await new Promise<void>(resolve=>{
				const finish = ()=>{
					wakeRetry = null;
					window.clearTimeout(t);
					resolve();
				};
				const t = window.setTimeout(finish, delay);
				wakeRetry = finish;
			});
		},
		connectionAckWaitTimeout: 10_000,
		keepAlive: 20_000,
		on: {
			connecting: ()=>{
				state = "connecting";
				console.log("WebSocket connecting.");
				armTimer(15_000, "connect");
			},
			opened: socket=>{
				activeSocket = socket instanceof WebSocket ? socket : null;
				console.log("WebSocket opened.");
			},
			connected: socket=>{
				if (socket !== activeSocket || (socket instanceof WebSocket && socket.readyState !== WebSocket.OPEN)) return;
				clearTimer();
				state = "connected";
				wsClient_connectCount++;
				console.log(`WebSocket connected. (count: ${wsClient_connectCount})`);
				RunInAction("wsClient.onConnected", ()=>store.wvc.webSocketConnected = true);

				// connection_init already authenticated the socket before connection_ack; only call signInAttach if auth changed mid-handshake
				if (GetUserInfoJWTString() !== lastInitJWT) AttachUserJWTToWebSocketConnection();
			},
			ping: received=>{
				if (!received && state == "connected") armTimer(8_000, "keepalive pong");
			},
			pong: received=>{
				if (received && state == "connected") clearTimer();
			},
			closed: event=>markDisconnected(event as {code?: number, reason?: string}),
			error: (error: any)=>{
				console.error("WebSocket error:", error?.message ?? error);
				const target = error?.target;
				// detach handlers on the failed socket so its trailing onclose cannot fire into graphql-ws's shared emitter after retry starts
				if (target instanceof WebSocket) {
					target.onclose = target.onerror = target.onmessage = target.onopen = null;
					if (target.readyState <= WebSocket.OPEN) { try { target.close(); } catch {} }
					if (state != "disconnected") markDisconnected();
				}
			},
		},
	});

	// wake stalled retries or probe half-open sockets after OS sleep / network loss
	const checkConnectionOnWake = (source: "online" | "visibility")=>{
		CheckIfUserInfoTokenExpired();
		if (state == "disconnected") {
			wakeRetry?.();
			return;
		}
		if (state == "connecting") {
			const elapsed = Date.now() - timerStartedAt;
			if (activeSocket?.readyState == WebSocket.CLOSING || elapsed >= 15_000 || (source == "online" && elapsed > 1500)) terminateSocket(true);
			return;
		}
		if (!activeSocket || activeSocket.readyState !== WebSocket.OPEN) {
			terminateSocket(true);
			return;
		}
		if (timer != null) {
			if (Date.now() - timerStartedAt >= 8_000) terminateSocket(true);
			return;
		}
		try {
			activeSocket.send(JSON.stringify({type: "ping"}));
			armTimer(8_000, `${source} pong`);
		} catch {
			terminateSocket(true);
		}
	};
	window.addEventListener("online", ()=>checkConnectionOnWake("online"));
	document.addEventListener("visibilitychange", ()=>{
		if (document.visibilityState == "visible") checkConnectionOnWake("visibility");
	});

	wsLink = new GraphQLWsLink(wsClient);

	// using the ability to split links, you can send data to each link depending on what kind of operation is being sent
	link = split(
		// split based on operation type
		({query})=>{
			const definition = getMainDefinition(query);
			return (
				definition.kind === "OperationDefinition" &&
				definition.operation === "subscription"
			);
		},
		wsLink,
		httpLink,
	);
	link_withErrorHandling = from([
		onError(info=>{
			// wait a moment before processing, so that call-specific error-handling can be done first (and so it can set the "ignoreInGlobalGQLErrorHandler" field if desired)
			setTimeout(()=>{
				const {error, operation} = info;
				const errAny = error as any;

				if (errAny["graphQLErrors"]) {
					const graphQLErrors = errAny["graphQLErrors"];
					if (graphQLErrors?.[0]?.["ignoreInGlobalGQLErrorHandler"]) return;

					for (const err of graphQLErrors) {
						const {message, locations, path} = err;
						console.error(`[GraphQL error] @message:`, message, "@locations:", locations, "@path:", path, "@operation", JSON.stringify(operation));
					}
				}

				if (errAny["networkError"]) console.error(`[Network error]:`, errAny["networkError"], "@operation", JSON.stringify(operation));
			});
		}),
		setContext((_, prevContext)=>{
			// get the authentication token from local storage if it exists
			const token = GetUserInfoJWTString();
			const headers = (prevContext as any)?.headers ?? {};
			const finalHeaders = {...headers};
			// only attach the "authorization" header if there's a valid token to place there (otherwise server will error)
			if (token) finalHeaders["authorization"] = `Bearer ${token}`;
			// return the headers to the context so httpLink can read them
			return {
				headers: finalHeaders,
			};
		}),
		link,
	]);
	apolloClient = new ApolloClient({
		//credentials: "include", // allows cookies to be sent with "graphql" calls (eg. for passing passportjs session-token with mutation/command calls) // this way doesn't work, I think because we send a custom "link"
		link: link_withErrorHandling,
		// replace InMemoryCache with VoidCache, because even a "not used" InMemoryCache has significant overhead, for checking for cache matches and such (>1s over ~25s map-load)
		cache: new VoidCache(),
		// default to not using the cache (it does nothing for subscriptions, and often does *opposite* of what we want for queries [eg. search]; and even when wanted, it's better to explicitly set it)
		defaultOptions: {
			watchQuery: {
				fetchPolicy: "no-cache",
				errorPolicy: "ignore",
			},
			query: {
				fetchPolicy: "no-cache",
				errorPolicy: "all",
			},
		} as any,
	});

	// Strip any already-expired JWT before initializing MGL user state;
	// connection_init sends the same JWT so subscriptions are authenticated before connection_ack.
	CheckIfUserInfoTokenExpired();
	SendUserJWTToMGL();
}

let cancelActiveAttachJWT: (()=>void) | null = null;

export async function AttachUserJWTToWebSocketConnection() {
	cancelActiveAttachJWT?.();
	let cancelled = false;
	let sub: {unsubscribe(): void} | undefined;
	let resolveSub: ((val: FetchResult<{signInAttach: {success: boolean}}> | null)=>void) | undefined;
	const cancel = ()=>{
		cancelled = true;
		if (cancelActiveAttachJWT == cancel) cancelActiveAttachJWT = null;
		sub?.unsubscribe();
		resolveSub?.(null);
	};
	cancelActiveAttachJWT = cancel;

	if (!store.wvc.webSocketConnected) {
		cancelActiveAttachJWT = null;
		await SendUserJWTToMGL(true);
		return;
	}

	const jwt = GetUserInfoJWTString();
	const fetchResult = await new Promise<FetchResult<{signInAttach: {success: boolean}}> | null>(resolve=>{
		resolveSub = resolve;
		const finish = (val: FetchResult<{signInAttach: {success: boolean}}> | null)=>{
			if (cancelActiveAttachJWT == cancel) cancelActiveAttachJWT = null;
			sub?.unsubscribe();
			resolve(val);
		};
		sub = apolloClient.subscribe<{signInAttach: {success: boolean}}>({
			query: gql`subscription($input: SignInAttachInput!) { signInAttach(input: $input) { success } }`,
			variables: {input: {jwt}},
		}).subscribe({
			next: data=>finish(data as any),
			error: err=>finish({error: err} as any),
			complete: ()=>finish(null),
		});
		if (cancelActiveAttachJWT != cancel) sub.unsubscribe();
	});
	if (cancelled) return;

	const err = (fetchResult as {error?: unknown} | null)?.error;
	if (err) {
		console.error(`Error attaching auth-data jwt to websocket connection; you'll likely need to sign-in again. This is likely benign, eg. when changing the "?db=[dev/prod]" url-flag. @error:`, err);
	} else if (fetchResult != null) {
		console.log("Tried attaching auth-data jwt to websocket connection. @success:", fetchResult.data?.signInAttach?.success);
	}
	await SendUserJWTToMGL(true);
}
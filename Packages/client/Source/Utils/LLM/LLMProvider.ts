import {LLMGenerateRequest, LLMGenerateResponse, LLMProvider, LLMProviderMode} from "./LLMTypes.js";

const API_KEY_STORAGE_KEY = "dm_llm_byok_api_key";

/** Stored outside MobX store so secret API keys never leak into Clone(store) debug logs or mobx-sync. */
export function GetStoredLLMApiKey(): string {
	try { return localStorage.getItem(API_KEY_STORAGE_KEY) ?? ""; } catch { return ""; }
}

export function SetStoredLLMApiKey(key: string) {
	try {
		const trimmed = key.trim();
		if (trimmed) localStorage.setItem(API_KEY_STORAGE_KEY, trimmed);
		else localStorage.removeItem(API_KEY_STORAGE_KEY);
	} catch {}
}

function ExtractErrorMessage(status: number, bodyText: string): string {
	try {
		const parsed = JSON.parse(bodyText);
		const msg = parsed?.error?.message ?? parsed?.message ?? parsed?.detail;
		if (typeof msg == "string" && msg.trim()) return `HTTP ${status}: ${msg.trim()}`;
	} catch {}
	const defaults: Record<number, string> = {
		401: "HTTP 401: Unauthorized — check that your API key is valid.",
		402: "HTTP 402: Insufficient credits on your API account.",
		429: "HTTP 429: Rate limit exceeded — wait a moment or try another model.",
	};
	if (defaults[status]) return defaults[status];
	const snippet = bodyText.trim().slice(0, 240);
	return snippet ? `HTTP ${status}: ${snippet}` : `HTTP ${status} error from LLM API.`;
}

function ExtractChoiceContent(data: any): string {
	const content = data?.choices?.[0]?.message?.content;
	if (typeof content == "string") return content;
	if (Array.isArray(content)) {
		return content.map((p: any)=>typeof p == "string" ? p : typeof p?.text == "string" ? p.text : "").join("\n");
	}
	return "";
}

export class DirectOpenAICompatibleProvider implements LLMProvider {
	readonly mode = LLMProviderMode.direct;
	constructor(private config: {baseURL: string, apiKey: string}) {}

	async generate(req: LLMGenerateRequest): Promise<LLMGenerateResponse> {
		const trimmedBase = this.config.baseURL.trim().replace(/\/+$/, "");
		if (!trimmedBase) throw new Error("API Base URL is empty. Configure an endpoint in Settings.");
		const url = trimmedBase.endsWith("/chat/completions") ? trimmedBase : `${trimmedBase}/chat/completions`;

		const apiKey = this.config.apiKey.trim();
		const isLocalhost = /^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])(?::\d+)?\b/i.test(url);
		if (!apiKey && !isLocalhost) throw new Error("API key is required for direct browser-to-API calls. Open Settings to enter your key.");
		if (!req.model.trim()) throw new Error("Model name is empty. Open Settings to choose a model.");

		const headers: Record<string, string> = {"Content-Type": "application/json"};
		if (apiKey) headers["Authorization"] = `Bearer ${apiKey}`;
		if (url.includes("openrouter.ai")) {
			headers["HTTP-Referer"] = typeof window != "undefined" ? window.location.origin : "https://debatemap.app";
			headers["X-Title"] = "Debate Map";
		}

		const runRequest = async(useJsonMode: boolean, useTemp: boolean)=>{
			const body: Record<string, unknown> = {model: req.model.trim(), messages: req.messages};
			if (useTemp) body.temperature = 0.7;
			if (useJsonMode) body.response_format = {type: "json_object"};
			let res: Response;
			try {
				res = await fetch(url, {method: "POST", headers, body: JSON.stringify(body), signal: req.signal});
			} catch (ex: any) {
				if (ex?.name == "AbortError") throw new Error("Generation canceled.");
				throw new Error(`Network/CORS error contacting ${url}: ${ex?.message ?? String(ex)}`);
			}
			return {res, text: await res.text()};
		};

		let useJsonMode = true, useTemp = true;
		let {res, text} = await runRequest(useJsonMode, useTemp);
		for (let i = 0; i < 2 && res.status == 400; i++) {
			const retryNoJson = useJsonMode && /response_format|json_object/i.test(text);
			const retryNoTemp = useTemp && /temperature/i.test(text);
			if (!retryNoJson && !retryNoTemp) break;
			if (retryNoJson) useJsonMode = false;
			if (retryNoTemp) useTemp = false;
			({res, text} = await runRequest(useJsonMode, useTemp));
		}
		if (!res.ok) throw new Error(ExtractErrorMessage(res.status, text));

		let data: any;
		try {
			data = JSON.parse(text);
		} catch (ex: any) {
			throw new Error(`Invalid JSON payload returned by LLM API: ${ex?.message ?? String(ex)}`);
		}

		const content = ExtractChoiceContent(data);
		if (!content.trim()) throw new Error("LLM API returned a response with empty message content.");

		return {
			content,
			model: typeof data?.model == "string" && data.model ? data.model : req.model.trim(),
			totalTokens: typeof data?.usage?.total_tokens == "number" ? data.usage.total_tokens : undefined,
		};
	}
}
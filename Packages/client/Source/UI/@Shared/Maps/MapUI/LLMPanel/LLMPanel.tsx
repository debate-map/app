import React, {useEffect, useMemo, useRef, useState} from "react";
import {DMap, Me, MeID} from "dm_common";
import {CatchBail, GetAsync, observer_mgl} from "mobx-graphlink";
import {Button, CheckBox, Column, Div, Row, Text, TextArea} from "react-vcomponents";
import {GetViewportRect, InfoButton, RunInAction, RunInAction_Set} from "web-vcore";
import {store} from "Store";
import {GetNodeColor} from "Store/db_ext/nodes.js";
import {GetMapState} from "Store/main/maps/mapStates/$mapState.js";
import {ACTNodeSelect, GetSelectedNodePath} from "Store/main/maps/mapViews/$mapView.js";
import {ShowSignInPopup} from "UI/@Shared/NavBar/UserPanel.js";
import {currentMapUI} from "UI/@Shared/Maps/MapUI.js";
import {InsertSingleLLMSuggestion} from "Utils/LLM/LLMNodeInserter.js";
import {GetPresetsForContext} from "Utils/LLM/LLMPresets.js";
import {DirectOpenAICompatibleProvider, GetStoredLLMApiKey} from "Utils/LLM/LLMProvider.js";
import {ParseLLMResponse} from "Utils/LLM/LLMResponseParser.js";
import {FetchLLMServerStatus, ServerLLMProvider} from "Utils/LLM/LLMServerClient.js";
import {BuildLLMTreeContext, BuildSystemPrompt} from "Utils/LLM/LLMTreeContext.js";
import {HasChinaSensitiveContext, IsChineseLLMModel, LLMChatMessage, LLMChildSuggestion, LLMGenerationSet, LLMProviderMode} from "Utils/LLM/LLMTypes.js";
import {liveSkin} from "Utils/Styles/SkinManager.js";
import {zIndexes} from "Utils/UI/ZIndexes.js";
import {LLMPanelSettings} from "./LLMPanelSettings.js";
import {LLMSuggestionCard} from "./LLMSuggestionCard.js";

const DEFAULT_PANEL_WIDTH = 400;
const MIN_PANEL_WIDTH = 300;
const MAX_PANEL_WIDTH = 660;
const MAX_CHAT_MESSAGES = 20;
const MAX_CHAT_CHARS = 36_000;
let nextSetCounter = 0;

function BuildTrimmedChatMessages(systemMsg: LLMChatMessage, priorMessages: LLMChatMessage[], userPrompt: string): LLMChatMessage[] {
	const turns = priorMessages.filter(m=>m.role != "system");
	const userMsg: LLMChatMessage = {role: "user", content: userPrompt};
	let start = 0;
	const totalChars = ()=>{
		let sum = systemMsg.content.length + userMsg.content.length;
		for (let i = start; i < turns.length; i++) sum += turns[i].content.length;
		return sum;
	};
	// server rejects >20 messages or >40k bytes; drop oldest turns to stay safely under both
	while (start < turns.length && (turns.length - start + 2 > MAX_CHAT_MESSAGES || totalChars() > MAX_CHAT_CHARS)) {
		start += turns[start]?.role == "user" && turns[start + 1]?.role == "assistant" ? 2 : 1;
	}
	return [systemMsg, ...turns.slice(start), userMsg];
}

export function OpenLLMPanelForNode(mapID: string, targetPath: string) {
	RunInAction("OpenLLMPanelForNode", ()=>{
		GetMapState.NN(mapID).llmPanelOpen = true;
		store.main.llm.pinnedTargetPath = targetPath;
		if (store.main.llm.followSelectedNode) ACTNodeSelect(mapID, targetPath);
	});
}

function ScrollToMapNode(path: string, panelWidth = 0) {
	const mapUI = currentMapUI();
	const box = mapUI?.findNodeBox(path, true);
	const mapUIEl = box?.closest(".MapUI");
	if (!mapUI || !box || !mapUIEl) return;
	// scrollToMakeRectVisible expects coordinates relative to the .MapUI canvas, not the browser viewport
	const rectInMap = GetViewportRect(box).NewPosition(p=>p.Minus(GetViewportRect(mapUIEl).Position));
	const viewportWidth = mapUI.elem?.clientWidth ?? window.innerWidth;
	const maxExtraRight = Math.max(0, viewportWidth - rectInMap.width - 200);
	const targetRect = panelWidth > 0 ? rectInMap.NewWidth(w=>w + Math.min(panelWidth, maxExtraRight)) : rectInMap;
	mapUI.scrollToMakeRectVisible(targetRect, 100, true);
}

export const LLMPanel = observer_mgl(({map}: {map: DMap})=>{
	const llmState = store.main.llm;
	const user = Me.CatchBail(null);
	const userID = MeID.CatchBail(null);

	const selectedNodePath = CatchBail(null, ()=>GetSelectedNodePath(map.id));
	const defaultRootPath = map.rootNode ? `${map.rootNode}` : "";
	const lastSelectedPathRef = useRef<{mapID: string, path: string} | null>(null);
	if (selectedNodePath && (!defaultRootPath || selectedNodePath.startsWith(defaultRootPath))) {
		lastSelectedPathRef.current = {mapID: map.id, path: selectedNodePath};
	}
	const rememberedSelectedPath = lastSelectedPathRef.current?.mapID == map.id ? lastSelectedPathRef.current.path : null;
	const pinnedForMap = llmState.pinnedTargetPath && (!defaultRootPath || llmState.pinnedTargetPath.startsWith(defaultRootPath))
		? llmState.pinnedTargetPath
		: null;
	const effectiveTargetPath = llmState.followSelectedNode
		? (selectedNodePath || rememberedSelectedPath || pinnedForMap || defaultRootPath)
		: (pinnedForMap || selectedNodePath || rememberedSelectedPath || defaultRootPath);

	const lastTreeContextRef = useRef<{mapID: string, path: string, ctx: NonNullable<ReturnType<typeof BuildLLMTreeContext>>} | null>(null);
	const prevCtxForTarget = lastTreeContextRef.current?.mapID == map.id && lastTreeContextRef.current?.path == effectiveTargetPath
		? lastTreeContextRef.current.ctx
		: null;
	const liveTreeContext = CatchBail(null, ()=>BuildLLMTreeContext(map, effectiveTargetPath, user, false, prevCtxForTarget));
	if (liveTreeContext != null) lastTreeContextRef.current = {mapID: map.id, path: effectiveTargetPath, ctx: liveTreeContext};
	const treeContext = liveTreeContext ?? prevCtxForTarget;
	const targetNodeID = treeContext?.targetNode.id;
	const targetNodeType = treeContext?.targetNode.type;
	const existingChildrenTotalCount = treeContext?.existingChildrenTotalCount;
	const validOptionKeys = treeContext?.validChildOptions.map(o=>o.key).join(",") ?? "";
	const presets = useMemo(
		()=>GetPresetsForContext(treeContext),
		// eslint-disable-next-line react-hooks/exhaustive-deps
		[targetNodeID, targetNodeType, existingChildrenTotalCount, validOptionKeys],
	);

	const session = effectiveTargetPath ? llmState.GetSession(map.id, effectiveTargetPath) : undefined;
	const activeSet: LLMGenerationSet | undefined = session && session.sets.length > 0
		? session.sets[session.activeSetIndex.KeepBetween(0, session.sets.length - 1)]
		: undefined;

	const [apiKey, setApiKey] = useState(()=>GetStoredLLMApiKey());
	const [selectedPresetID, setSelectedPresetID] = useState<string | null>(null);
	const [promptText, setPromptText] = useState("");
	const [followUpText, setFollowUpText] = useState("");
	const [showComposer, setShowComposer] = useState(false);
	const [showDismissed, setShowDismissed] = useState(false);
	const [serverStatusError, setServerStatusError] = useState<string | null>(null);

	const mountedRef = useRef(true);
	const serverStatusReqIDRef = useRef(0);
	const resizeCleanupRef = useRef<(() => void) | null>(null);
	const abortControllersRef = useRef<Map<string, AbortController>>(new Map());
	const lastTargetPathRef = useRef("");
	const recommendedModelIDsRef = useRef<Set<string>>(new Set());
	if (llmState.serverStatus?.recommendedModels) {
		recommendedModelIDsRef.current = new Set(llmState.serverStatus.recommendedModels.map(m=>m.id));
	}

	useEffect(()=>{
		if (effectiveTargetPath != lastTargetPathRef.current) {
			lastTargetPathRef.current = effectiveTargetPath;
			setSelectedPresetID(presets[0]?.id ?? null);
			setPromptText(presets[0]?.prompt ?? "");
			setFollowUpText("");
			setShowComposer(false);
		} else if (presets[0]) {
			const firstPreset = presets[0];
			setPromptText(cur=>{
				if (cur) return cur;
				setSelectedPresetID(firstPreset.id);
				return firstPreset.prompt;
			});
		}
	}, [effectiveTargetPath, presets]);

	useEffect(()=>{
		mountedRef.current = true;
		return ()=>{
			mountedRef.current = false;
			resizeCleanupRef.current?.();
			for (const controller of abortControllersRef.current.values()) controller.abort();
		};
	}, []);

	const activeServerModel = llmState.serverModel.trim() || llmState.serverStatus?.defaultModel || "";
	const activeModel = llmState.providerMode == LLMProviderMode.server ? activeServerModel : llmState.directModel;

	const refreshServerStatus = (requestedModel?: string)=>{
		const reqID = ++serverStatusReqIDRef.current;
		setServerStatusError(null);
		FetchLLMServerStatus(requestedModel)
			.then(status=>{
				if (!mountedRef.current || serverStatusReqIDRef.current != reqID) return;
				setServerStatusError(null);
				RunInAction_Set(()=>llmState.serverStatus = status);
			})
			.catch((ex: any)=>{
				if (!mountedRef.current || serverStatusReqIDRef.current != reqID) return;
				setServerStatusError(ex?.message ?? String(ex));
			});
	};

	useEffect(()=>{
		if (llmState.providerMode != LLMProviderMode.server) return;
		const requested = llmState.serverModel.trim();
		const isKnown = !requested || recommendedModelIDsRef.current.has(requested);
		const timer = setTimeout(()=>refreshServerStatus(requested || undefined), isKnown ? 0 : 350);
		return ()=>{
			clearTimeout(timer);
			serverStatusReqIDRef.current++;
		};
	}, [llmState.providerMode, userID, llmState.serverModel]);

	const currentSessionKey = effectiveTargetPath ? `${map.id}::${effectiveTargetPath}` : "";
	const cancelCurrentGeneration = ()=>{
		const controller = currentSessionKey ? abortControllersRef.current.get(currentSessionKey) : undefined;
		if (controller) controller.abort();
		else if (session?.isGenerating) RunInAction_Set(()=>session.isGenerating = false);
	};

	const runGeneration = async(isFollowUp: boolean)=>{
		const targetPath = effectiveTargetPath;
		if (!treeContext || !targetPath) return;
		const userPrompt = (isFollowUp ? followUpText : promptText).trim();
		if (!userPrompt) return;

		const sessionKey = `${map.id}::${targetPath}`;
		const currentSession = llmState.EnsureSession(map.id, targetPath);
		if (treeContext.validChildOptions.length == 0) {
			RunInAction_Set(()=>currentSession.error = "No valid child node types can be added under this node.");
			return;
		}

		const latestKey = GetStoredLLMApiKey();
		if (latestKey != apiKey) setApiKey(latestKey);

		const provider = llmState.providerMode == LLMProviderMode.server
			? new ServerLLMProvider()
			: new DirectOpenAICompatibleProvider({baseURL: llmState.directBaseURL, apiKey: latestKey});

		abortControllersRef.current.get(sessionKey)?.abort();
		const controller = new AbortController();
		abortControllersRef.current.set(sessionKey, controller);
		const isCurrent = ()=>abortControllersRef.current.get(sessionKey) == controller;

		RunInAction("LLMPanel.generateStart", ()=>{
			currentSession.isGenerating = true;
			currentSession.error = null;
		});

		try {
			// Ensure full tree context (all children/premises) is loaded before sending to the LLM.
			const fullContext = (await GetAsync(()=>BuildLLMTreeContext(map, targetPath, Me(), true))) ?? treeContext;
			if (!isCurrent() || controller.signal.aborted) {
				if (isCurrent()) RunInAction_Set(()=>currentSession.isGenerating = false);
				return;
			}
			const systemMsg: LLMChatMessage = {role: "system", content: BuildSystemPrompt(fullContext)};
			const nextMessages = BuildTrimmedChatMessages(systemMsg, isFollowUp ? currentSession.messages : [], userPrompt);

			const response = await provider.generate({messages: nextMessages, model: activeModel, signal: controller.signal});
			if (!isCurrent()) return;

			const parsed = ParseLLMResponse(response.content, fullContext.validChildOptions);
			const newSet: LLMGenerationSet = {
				id: `llm_set_${Date.now()}_${++nextSetCounter}`,
				index: currentSession.sets.length + 1,
				userPrompt,
				model: response.model,
				assistantSummary: parsed.assistantSummary,
				suggestions: parsed.suggestions,
				warnings: parsed.warnings,
				rawResponse: response.content,
				totalTokens: response.totalTokens,
			};

			RunInAction("LLMPanel.generateSuccess", ()=>{
				currentSession.messages = [...nextMessages, {role: "assistant", content: response.content}];
				currentSession.sets.push(newSet);
				currentSession.activeSetIndex = currentSession.sets.length - 1;
				currentSession.isGenerating = false;
				currentSession.error = null;
				llmState.showSettings = false;
				if (response.serverQuota) {
					const prev = llmState.serverStatus;
					llmState.serverStatus = {
						configured: true,
						signedIn: true,
						defaultModel: prev?.defaultModel ?? activeModel,
						selectedModel: activeModel || prev?.selectedModel || response.model,
						selectedModelCreditCost: response.serverQuota.creditCost,
						selectedModelError: null,
						recommendedModels: prev?.recommendedModels ?? [],
						weeklyCredits: response.serverQuota.weeklyCredits,
						creditsUsed: response.serverQuota.creditsUsed,
						creditsRemaining: response.serverQuota.creditsRemaining,
						resetsAtMs: response.serverQuota.resetsAtMs,
					};
				}
			});
			if (lastTargetPathRef.current == targetPath) {
				setShowComposer(false);
				if (isFollowUp) setFollowUpText("");
			}
		} catch (ex: any) {
			if (!isCurrent()) return;
			const errMsg = ex?.message ?? String(ex);
			RunInAction("LLMPanel.generateError", ()=>{
				currentSession.isGenerating = false;
				currentSession.error = controller.signal.aborted ? null : errMsg;
			});
			if (!controller.signal.aborted && /API key is required|Base URL is empty|Model name is empty/i.test(errMsg) && !llmState.showSettings) {
				RunInAction_Set(()=>llmState.showSettings = true);
			}
			// canceling an in-flight server call may already have reserved credits, so resync the displayed balance
			if (controller.signal.aborted && llmState.providerMode == LLMProviderMode.server) {
				refreshServerStatus(llmState.serverModel.trim() || undefined);
			}
		} finally {
			if (isCurrent()) abortControllersRef.current.delete(sessionKey);
		}
	};

	const updateSuggestion = (suggestion: LLMChildSuggestion, fn: (s: LLMChildSuggestion)=>void)=>{
		RunInAction("LLMPanel.updateSuggestion", ()=>fn(suggestion));
	};

	const handleAddSingleSuggestion = async(suggestion: LLMChildSuggestion)=>{
		if (userID == null) { ShowSignInPopup(); return; }
		if (!effectiveTargetPath || suggestion.status != "pending") return;

		updateSuggestion(suggestion, s=>{ s.status = "adding"; s.error = undefined; });
		try {
			const {addedNodePath} = await InsertSingleLLMSuggestion(map.id, effectiveTargetPath, suggestion);
			updateSuggestion(suggestion, s=>{ s.status = "added"; s.addedNodePath = addedNodePath; s.error = undefined; });
		} catch (ex: any) {
			updateSuggestion(suggestion, s=>{ s.status = "pending"; s.error = ex?.message ?? String(ex); });
		}
	};

	const panelWidth = (llmState.customPanelWidth ?? DEFAULT_PANEL_WIDTH).KeepBetween(MIN_PANEL_WIDTH, MAX_PANEL_WIDTH);
	const startResize = (e: React.MouseEvent)=>{
		e.preventDefault();
		resizeCleanupRef.current?.();
		const startX = e.clientX, startWidth = panelWidth;
		const onMove = (ev: MouseEvent)=>RunInAction_Set(()=>{
			llmState.customPanelWidth = (startWidth + (startX - ev.clientX)).KeepBetween(MIN_PANEL_WIDTH, MAX_PANEL_WIDTH);
		});
		const cleanup = ()=>{
			window.removeEventListener("mousemove", onMove);
			window.removeEventListener("mouseup", cleanup);
			window.removeEventListener("blur", cleanup);
			if (resizeCleanupRef.current == cleanup) resizeCleanupRef.current = null;
		};
		resizeCleanupRef.current = cleanup;
		window.addEventListener("mousemove", onMove);
		window.addEventListener("mouseup", cleanup);
		window.addEventListener("blur", cleanup);
	};

	const needsKeyWarning = llmState.providerMode == LLMProviderMode.direct && !apiKey && !/^https?:\/\/(localhost|127\.0\.0\.1|\[::1\])/i.test(llmState.directBaseURL);
	const targetColor = treeContext
		? GetNodeColor({type: treeContext.targetNode.type, displayPolarity: treeContext.targetNode.polarity ?? undefined}, "background", false).alpha(0.85).css()
		: "rgba(80,80,80,.8)";

	const hasSets = session != null && session.sets.length > 0 && activeSet != null;
	const visibleSuggestions = activeSet ? activeSet.suggestions.filter(s=>showDismissed || s.status != "dismissed") : [];
	const dismissedCount = activeSet ? activeSet.suggestions.filter(s=>s.status == "dismissed").length : 0;
	const serverStatus = llmState.serverStatus;
	const serverCost = serverStatus
		? (serverStatus.selectedModel.toLowerCase() == activeServerModel.toLowerCase()
			? serverStatus.selectedModelCreditCost
			: serverStatus.recommendedModels.find(m=>m.id == activeServerModel)?.creditCost ?? null)
		: null;
	const quotaLabel = llmState.providerMode == LLMProviderMode.server && serverStatus
		? `${serverStatus.signedIn ? `${serverStatus.creditsRemaining} cr left` : `${serverStatus.weeklyCredits} cr/wk`}${serverCost != null ? ` · ${serverCost} cr/call` : ""}`
		: null;
	const showChinaSensitivityNote = activeModel.length > 0 && IsChineseLLMModel(activeModel) && HasChinaSensitiveContext(treeContext);

	return (
		<Column style={{
			position: "absolute",
			right: 0,
			top: 0,
			width: panelWidth,
			maxHeight: "calc(100% - 8px)",
			overflow: "hidden",
			boxSizing: "border-box",
			zIndex: zIndexes.draggable + 1,
			background: liveSkin.NavBarPanelBackgroundColor().css(),
			color: liveSkin.TextColor().css(),
			border: liveSkin.OverlayBorder(),
			borderTop: "none",
			borderRight: "none",
			borderRadius: "0 0 0 10px",
			boxShadow: liveSkin.NavBarBoxShadow(),
			padding: 6,
			gap: 5,
		}}>
			<div
				title="Drag to resize (double-click to reset)"
				onMouseDown={startResize}
				onDoubleClick={()=>RunInAction_Set(()=>llmState.customPanelWidth = null)}
				style={{position: "absolute", left: -2, top: 0, bottom: 0, width: 6, cursor: "col-resize"}}
			/>

			{/* Single clean top bar: Target node pill + minimal controls */}
			<Row center style={{gap: 5, flexShrink: 0}}>
				{treeContext ? (
					<Row
						center
						p="3px 7px"
						title={`${treeContext.ancestors.map(a=>a.title).concat(treeContext.targetNode.title).join(" › ")} (${treeContext.existingChildrenTotalCount} existing children)`}
						style={{
							flex: 1,
							minWidth: 0,
							background: targetColor,
							color: liveSkin.NodeTextColor().css(),
							borderRadius: 5,
							border: "1px solid rgba(0,0,0,.45)",
							gap: 5,
						}}
					>
						<Text style={{fontSize: 12.5, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap"}}>
							{treeContext.targetNode.title}
						</Text>
					</Row>
				) : (
					<Text style={{flex: 1, fontSize: 12, opacity: 0.78}}>Click any node to target it</Text>
				)}
				{showChinaSensitivityNote && (
					<InfoButton
						text={`The active model (${activeModel}) is from a Chinese AI provider and may refuse or restrict answers on topics related to China, Taiwan, or related political subjects. If suggestions look limited, switch to a non-Chinese model (e.g. GPT-OSS 120B, Gemini, or Claude) in Settings.`}
					/>
				)}
				{hasSets && (
					<Button
						p="2px 7px"
						text={showComposer ? "Hide" : "New"}
						title={showComposer ? "Hide prompt composer" : "Start a new prompt"}
						style={{fontSize: 12}}
						onClick={()=>setShowComposer(v=>!v)}
					/>
				)}
				<Button
					p="2px 7px"
					text={needsKeyWarning ? "Settings •" : "Settings"}
					title="LLM mode, model & quota settings"
					style={{fontSize: 12, fontWeight: llmState.showSettings || needsKeyWarning ? "bold" : "normal"}}
					onClick={()=>RunInAction_Set(()=>llmState.showSettings = !llmState.showSettings)}
				/>
				<Button
					p="2px 7px"
					text="×"
					title="Close"
					style={{fontSize: 13, fontWeight: "bold"}}
					onClick={()=>RunInAction_Set(()=>GetMapState.NN(map.id).llmPanelOpen = false)}
				/>
			</Row>

			{llmState.showSettings && (
				<LLMPanelSettings
					apiKey={apiKey}
					onApiKeyChange={setApiKey}
					effectiveTargetPath={effectiveTargetPath}
					serverStatusError={serverStatusError}
					onRetryServerStatus={()=>refreshServerStatus(llmState.serverModel.trim() || undefined)}
				/>
			)}

			{treeContext?.addChildBlockedReason && (
				<Row center p="3px 6px" style={{background: "rgba(255,235,190,.9)", border: "1px solid rgba(180,120,0,.4)", borderRadius: 4, gap: 6, flexShrink: 0}}>
					<Div style={{fontSize: 12, flex: 1, whiteSpace: "normal"}}>{treeContext.addChildBlockedReason}</Div>
					{userID == null && <Button p="1px 7px" text="Sign in" style={{fontSize: 12}} onClick={()=>ShowSignInPopup()}/>}
				</Row>
			)}

			{/* Prompt composer (auto-hides once suggestions appear so only one input is visible at a time) */}
			{(!hasSets || showComposer) && (
				<Column style={{gap: 5, flexShrink: 0}}>
					<Row style={{flexWrap: "wrap", gap: 4}}>
						{presets.map(p=>(
							<Button
								key={p.id}
								p="2px 7px"
								text={p.label}
								title={p.shortDescription}
								style={{fontSize: 12, fontWeight: selectedPresetID == p.id ? "bold" : "normal", opacity: selectedPresetID == p.id ? 1 : 0.82}}
								onClick={()=>{ setSelectedPresetID(p.id); setPromptText(p.prompt); }}
							/>
						))}
					</Row>
					<TextArea
						instant={true}
						rows={2}
						placeholder="What child nodes should the LLM suggest?"
						style={{width: "100%", minHeight: 44, maxHeight: 130, resize: "vertical", fontSize: 12.5, lineHeight: 1.35, background: "rgba(255,255,255,.92)", borderRadius: 4}}
						value={promptText}
						onChange={val=>{
							setPromptText(val);
							setSelectedPresetID(presets.find(p=>p.prompt == val)?.id ?? null);
						}}
						onKeyDown={e=>{
							if ((e.metaKey || e.ctrlKey) && e.key == "Enter" && !session?.isGenerating) {
								e.preventDefault();
								runGeneration(false);
							}
						}}
					/>
					<Row center style={{gap: 6}}>
						{!session?.isGenerating ? (
							<Button
								p="3px 11px"
								text="Generate"
								enabled={treeContext != null && promptText.trim().length > 0}
								style={{fontSize: 12.5, fontWeight: "bold"}}
								onClick={()=>runGeneration(false)}
							/>
						) : (
							<>
								<Button p="3px 10px" text="Cancel" style={{fontSize: 12.5, fontWeight: "bold"}} onClick={cancelCurrentGeneration}/>
								<Text style={{fontSize: 12, opacity: 0.85}}>Generating...</Text>
							</>
						)}
						<div style={{flex: 1}}/>
						{quotaLabel && <Text style={{fontSize: 11.5, opacity: 0.72}}>{quotaLabel}</Text>}
					</Row>
				</Column>
			)}

			{session?.error && (
				<Div p={5} style={{background: "rgba(254,226,226,.95)", border: "1px solid rgba(185,28,28,.4)", borderRadius: 4, fontSize: 12, color: "rgb(153,27,27)", whiteSpace: "normal", wordBreak: "break-word", flexShrink: 0}}>
					{session.error}
				</Div>
			)}

			{/* Suggestions list + single Refine bar */}
			{hasSets && (
				<Column style={{flex: "1 1 auto", minHeight: 0, overflow: "hidden", gap: 5}}>
					{(session.sets.length > 1 || dismissedCount > 0 || (quotaLabel != null && !showComposer)) && (
						<Row center style={{gap: 4, flexWrap: "wrap", flexShrink: 0}}>
							{session.sets.length > 1 && session.sets.map((s, idx)=>(
								<Button
									key={s.id}
									p="1px 7px"
									text={`Set ${s.index}`}
									title={s.userPrompt}
									style={{fontSize: 11.5, fontWeight: idx == session.activeSetIndex ? "bold" : "normal", opacity: idx == session.activeSetIndex ? 1 : 0.72}}
									onClick={()=>RunInAction_Set(()=>session.activeSetIndex = idx)}
								/>
							))}
							<div style={{flex: 1}}/>
							{dismissedCount > 0 && (
								<CheckBox text={`Dismissed (${dismissedCount})`} style={{fontSize: 11}} value={showDismissed} onChange={setShowDismissed}/>
							)}
							{quotaLabel && !showComposer && (
								<Text style={{fontSize: 11.5, opacity: 0.72}}>{quotaLabel}</Text>
							)}
						</Row>
					)}

					<div style={{flex: "1 1 auto", minHeight: 0, overflowY: "auto", display: "flex", flexDirection: "column", gap: 6, paddingRight: 2}}>
						{activeSet.warnings.map((w, i)=>(
							<Div key={i} p="3px 6px" style={{fontSize: 11.5, background: "rgba(255,243,205,.9)", color: "rgb(146,64,14)", borderRadius: 4, whiteSpace: "normal", flexShrink: 0}}>
								{w}
							</Div>
						))}

						{visibleSuggestions.map(suggestion=>(
							<LLMSuggestionCard
								key={suggestion.id}
								suggestion={suggestion}
								validChildOptions={treeContext?.validChildOptions ?? []}
								canUserAddChildren={treeContext?.canUserAddChildren ?? false}
								addChildBlockedReason={treeContext?.addChildBlockedReason ?? null}
								onUpdate={fn=>updateSuggestion(suggestion, fn)}
								onAddSingleNode={()=>handleAddSingleSuggestion(suggestion)}
								onShowAddedNode={addedPath=>{
									if (!llmState.followSelectedNode) ACTNodeSelect(map.id, addedPath);
									ScrollToMapNode(addedPath, panelWidth);
								}}
								onTargetAddedNode={addedPath=>{
									OpenLLMPanelForNode(map.id, addedPath);
									if (!llmState.followSelectedNode) ACTNodeSelect(map.id, addedPath);
									ScrollToMapNode(addedPath, panelWidth);
								}}
							/>
						))}

						{visibleSuggestions.length == 0 && (
							<Div p={8} style={{fontSize: 12, opacity: 0.75, textAlign: "center", whiteSpace: "normal"}}>
								All suggestions dismissed.
							</Div>
						)}
					</div>

					<Row center style={{gap: 5, paddingTop: 4, borderTop: liveSkin.OverlayBorder(), flexShrink: 0}}>
						<TextArea
							instant={true}
							rows={1}
							placeholder="Refine suggestions (e.g. shorter, empirical)..."
							style={{flex: 1, minHeight: 30, maxHeight: 90, resize: "vertical", fontSize: 12, lineHeight: 1.35, background: "rgba(255,255,255,.95)", borderRadius: 4}}
							value={followUpText}
							onChange={setFollowUpText}
							onKeyDown={e=>{
								if ((e.metaKey || e.ctrlKey) && e.key == "Enter" && !session.isGenerating && followUpText.trim()) {
									e.preventDefault();
									runGeneration(true);
								}
							}}
						/>
						{!session.isGenerating ? (
							<Button
								p="4px 9px"
								text="Refine"
								enabled={followUpText.trim().length > 0}
								style={{fontSize: 12, fontWeight: "bold"}}
								onClick={()=>runGeneration(true)}
							/>
						) : (
							<Button p="4px 9px" text="Cancel" style={{fontSize: 12, fontWeight: "bold"}} onClick={cancelCurrentGeneration}/>
						)}
					</Row>
				</Column>
			)}
		</Column>
	);
});
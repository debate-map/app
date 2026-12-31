import React, {useState} from "react";
import {observer_mgl} from "mobx-graphlink";
import {Button, CheckBox, Column, Div, Pre, Row, RowLR, Select, Text, TextInput} from "react-vcomponents";
import {RunInAction, RunInAction_Set, TextPlus} from "web-vcore";
import {store} from "Store";
import {GetStoredLLMApiKey, SetStoredLLMApiKey} from "Utils/LLM/LLMProvider.js";
import {LLM_DIRECT_PRESETS, LLMDirectProviderPreset, LLMProviderMode} from "Utils/LLM/LLMTypes.js";
import {liveSkin} from "Utils/Styles/SkinManager.js";

const splitAt = 74;
const CUSTOM_MODEL_VALUE = "__custom__";

type Props = {
	apiKey: string,
	onApiKeyChange: (key: string)=>void,
	effectiveTargetPath: string,
	serverStatusError: string | null,
	onRetryServerStatus: ()=>void,
};

export const LLMPanelSettings = observer_mgl(({apiKey, onApiKeyChange, effectiveTargetPath, serverStatusError, onRetryServerStatus}: Props)=>{
	const llmState = store.main.llm;
	const [showKey, setShowKey] = useState(false);
	const [forceCustomInput, setForceCustomInput] = useState(false);

	const presetInfo = LLM_DIRECT_PRESETS[llmState.directPreset] ?? LLM_DIRECT_PRESETS[LLMDirectProviderPreset.openrouter];
	const status = llmState.serverStatus;
	const recommended = status?.recommendedModels ?? [];
	const currentServerModel = llmState.serverModel.trim() || status?.defaultModel || "";
	const isRecommended = recommended.some(m=>m.id == currentServerModel);
	const showCustomServerInput = forceCustomInput || (currentServerModel.length > 0 && recommended.length > 0 && !isRecommended);
	const statusMatchesModel = status != null && status.selectedModel.toLowerCase() == currentServerModel.toLowerCase();
	const activeCreditCost = statusMatchesModel
		? status.selectedModelCreditCost
		: recommended.find(m=>m.id == currentServerModel)?.creditCost ?? null;

	return (
		<Column p={6} style={{background: liveSkin.OverlayPanelBackgroundColor().alpha(0.6).css(), borderRadius: 5, border: liveSkin.OverlayBorder(), gap: 4, flexShrink: 0}}>
			<RowLR splitAt={splitAt}>
				<Pre>Mode:</Pre>
				<Select
					displayType="button bar"
					options={[
						{name: "Direct (BYOK)", value: LLMProviderMode.direct},
						{name: "Server (Credits)", value: LLMProviderMode.server},
					]}
					childStyle={index=>{
						const active = (index == 0 ? LLMProviderMode.direct : LLMProviderMode.server) == llmState.providerMode;
						return active
							? {background: "rgba(30,60,90,.88)", color: "white", fontWeight: "bold", padding: "3px 9px", fontSize: 12}
							: {padding: "3px 9px", fontSize: 12, opacity: 0.8};
					}}
					value={llmState.providerMode}
					onChange={val=>RunInAction_Set(()=>llmState.providerMode = val)}
				/>
			</RowLR>

			{llmState.providerMode == LLMProviderMode.server ? (
				<Column p={5} style={{background: liveSkin.OverlayPanelBackgroundColor().css(), borderRadius: 4, border: liveSkin.OverlayBorder(), fontSize: 12, gap: 4}}>
					{status ? (
						<>
							<RowLR splitAt={splitAt}>
								<TextPlus info="Recommended low-cost models are listed first, or pick Custom model for any allowed OpenRouter ID (pricier models use more weekly credits). Different models carry different provider biases and content restrictions, so switching models can help on contested or sensitive topics (e.g. a non-Chinese model for China/Taiwan topics).">Model:</TextPlus>
								<Select
									style={{flex: 1, minWidth: 0}}
									options={[
										...recommended.map(m=>({name: `${m.label} (${m.creditCost} cr/call)`, value: m.id})),
										{name: "Custom model...", value: CUSTOM_MODEL_VALUE},
									]}
									value={showCustomServerInput ? CUSTOM_MODEL_VALUE : (currentServerModel || recommended[0]?.id)}
									onChange={val=>{
										if (val == CUSTOM_MODEL_VALUE) {
											setForceCustomInput(true);
										} else {
											setForceCustomInput(false);
											RunInAction_Set(()=>llmState.serverModel = val);
										}
									}}
								/>
							</RowLR>
							{showCustomServerInput && (
								<RowLR splitAt={splitAt}>
									<Pre>Model ID:</Pre>
									<TextInput
										instant={true}
										style={{flex: 1, minWidth: 0}}
										placeholder="e.g. anthropic/claude-sonnet-5.5"
										value={llmState.serverModel}
										onChange={val=>RunInAction_Set(()=>llmState.serverModel = val)}
									/>
								</RowLR>
							)}
							{statusMatchesModel && status.selectedModelError ? (
								<Div style={{color: "rgb(153,27,27)", whiteSpace: "normal"}}>{status.selectedModelError}</Div>
							) : showCustomServerInput && currentServerModel && !statusMatchesModel ? (
								<Text style={{opacity: 0.72, fontSize: 11.5}}>Checking model cost...</Text>
							) : null}
							<RowLR splitAt={splitAt}>
								<Pre>Credits:</Pre>
								<Text>
									{status.signedIn
										? `${status.creditsRemaining} / ${status.weeklyCredits} left`
										: `${status.weeklyCredits} / week (sign in to use)`}
									{activeCreditCost != null ? ` · ${activeCreditCost} cr/call` : ""}
								</Text>
							</RowLR>
							<RowLR splitAt={splitAt}>
								<Pre>Resets:</Pre>
								<Text>{new Date(status.resetsAtMs).toUTCString().replace(/:\d\d GMT$/, " UTC")}</Text>
							</RowLR>
							{serverStatusError && (
								<Row center style={{gap: 6}}>
									<Div style={{flex: 1, color: "rgb(153,27,27)", whiteSpace: "normal"}}>{serverStatusError}</Div>
									<Button p="1px 7px" text="Retry" onClick={onRetryServerStatus}/>
								</Row>
							)}
							{!status.configured && (
								<Div mt={2} style={{color: "rgb(153,27,27)", whiteSpace: "normal"}}>
									Server <b>OPENROUTER_API_KEY</b> is not set. Switch to <b>Direct (BYOK)</b> above to use your own key.
								</Div>
							)}
						</>
					) : serverStatusError ? (
						<Row center style={{gap: 6}}>
							<Div style={{flex: 1, color: "rgb(153,27,27)", whiteSpace: "normal"}}>Could not load server status: {serverStatusError}</Div>
							<Button p="1px 7px" text="Retry" onClick={onRetryServerStatus}/>
						</Row>
					) : (
						<Text style={{opacity: 0.78}}>Loading server status...</Text>
					)}
				</Column>
			) : (
				<>
					<RowLR splitAt={splitAt}>
						<Pre>Provider:</Pre>
						<Select
							style={{flex: 1}}
							options={[
								{name: LLM_DIRECT_PRESETS[LLMDirectProviderPreset.openrouter].label, value: LLMDirectProviderPreset.openrouter},
								{name: LLM_DIRECT_PRESETS[LLMDirectProviderPreset.openai].label, value: LLMDirectProviderPreset.openai},
								{name: LLM_DIRECT_PRESETS[LLMDirectProviderPreset.custom].label, value: LLMDirectProviderPreset.custom},
							]}
							value={llmState.directPreset}
							onChange={val=>llmState.ApplyDirectPreset(val)}
						/>
					</RowLR>
					<RowLR splitAt={splitAt}>
						<Pre>Base URL:</Pre>
						<TextInput instant={true} style={{flex: 1}} value={llmState.directBaseURL} onChange={val=>RunInAction_Set(()=>llmState.directBaseURL = val)}/>
					</RowLR>
					<RowLR splitAt={splitAt} rightStyle={{gap: 4}}>
						<TextPlus info="Saved only in your browser's localStorage (outside MobX sync). Requests go directly to the API URL, never through Debate Map's server.">API Key:</TextPlus>
						<TextInput
							instant={true}
							type={showKey ? "text" : "password"}
							style={{flex: 1, minWidth: 0}}
							placeholder="sk-or-... or sk-..."
							value={apiKey}
							onChange={val=>{ SetStoredLLMApiKey(val); onApiKeyChange(GetStoredLLMApiKey()); }}
						/>
						<Button p="2px 6px" text={showKey ? "Hide" : "Show"} onClick={()=>setShowKey(v=>!v)}/>
						{apiKey && <Button p="2px 6px" text="Clear" onClick={()=>{ SetStoredLLMApiKey(""); onApiKeyChange(""); }}/>}
					</RowLR>
					<RowLR splitAt={splitAt}>
						<Pre>Model:</Pre>
						<TextInput instant={true} style={{flex: 1}} placeholder={presetInfo.modelPlaceholder} value={llmState.directModel} onChange={val=>RunInAction_Set(()=>llmState.directModel = val)}/>
					</RowLR>
					{presetInfo.quickModels.length > 0 && (
						<Row style={{flexWrap: "wrap", gap: 4, paddingLeft: splitAt}}>
							{presetInfo.quickModels.map(m=>(
								<Button
									key={m.id}
									p="1px 6px"
									text={m.label}
									style={{fontSize: 11, opacity: llmState.directModel == m.id ? 1 : 0.78, fontWeight: llmState.directModel == m.id ? "bold" : "normal"}}
									onClick={()=>RunInAction_Set(()=>llmState.directModel = m.id)}
								/>
							))}
						</Row>
					)}
				</>
			)}

			<CheckBox
				mt={2}
				text="Follow selected node on map"
				style={{fontSize: 12}}
				value={llmState.followSelectedNode}
				onChange={val=>RunInAction("LLMPanelSettings.followSelectedNode", ()=>{
					llmState.followSelectedNode = val;
					if (!val && effectiveTargetPath) llmState.pinnedTargetPath = effectiveTargetPath;
				})}
			/>
		</Column>
	);
});
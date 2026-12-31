import React from "react";
import {observer_mgl} from "mobx-graphlink";
import {Button, Column, Div, Row, Select, Text, TextArea} from "react-vcomponents";
import {InfoButton} from "web-vcore";
import {GetNodeColor} from "Store/db_ext/nodes.js";
import {MakeChildOptionKey} from "Utils/LLM/LLMTreeContext.js";
import {LLMChildSuggestion, LLMValidChildOption} from "Utils/LLM/LLMTypes.js";
import {liveSkin} from "Utils/Styles/SkinManager.js";

type Props = {
	suggestion: LLMChildSuggestion,
	validChildOptions: LLMValidChildOption[],
	canUserAddChildren: boolean,
	addChildBlockedReason: string | null,
	onUpdate: (updater: (s: LLMChildSuggestion)=>void)=>void,
	onAddSingleNode: ()=>void,
	onShowAddedNode: (addedPath: string)=>void,
	onTargetAddedNode: (addedPath: string)=>void,
};

export const LLMSuggestionCard = observer_mgl((props: Props)=>{
	const {suggestion, validChildOptions, canUserAddChildren, addChildBlockedReason, onUpdate, onAddSingleNode, onShowAddedNode, onTargetAddedNode} = props;

	if (suggestion.status == "dismissed") {
		return (
			<Row center p="3px 7px" style={{background: liveSkin.OverlayPanelBackgroundColor().alpha(0.5).css(), borderRadius: 5, border: "1px dashed rgba(0,0,0,.25)", opacity: 0.75, gap: 6}}>
				<Text style={{flex: 1, fontSize: 12, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap", textDecoration: "line-through"}}>
					{suggestion.title}
				</Text>
				<Button p="1px 6px" text="Restore" style={{fontSize: 11}} onClick={()=>onUpdate(s=>s.status = "pending")}/>
			</Row>
		);
	}

	const nodeColor = GetNodeColor({type: suggestion.childType, displayPolarity: suggestion.polarity ?? undefined}, "background", false);
	const currentOption = validChildOptions.find(o=>o.key == MakeChildOptionKey(suggestion.childType, suggestion.childGroup, suggestion.polarity));
	const isPending = suggestion.status == "pending";
	const isAdding = suggestion.status == "adding";
	const showEditor = isPending || isAdding;

	return (
		<Column p={6} className="useLightText" style={{
			background: nodeColor.alpha(suggestion.status == "added" ? 0.65 : 0.85).css(),
			color: liveSkin.NodeTextColor().css(),
			borderRadius: 5,
			border: "1px solid rgba(0,0,0,.45)",
			gap: 4,
			flexShrink: 0,
		}}>
			{/* Single compact header + action row (fixed minHeight prevents jump between pending/adding/added) */}
			<Row center style={{gap: 5, minHeight: 24}}>
				{validChildOptions.length > 1 && showEditor ? (
					<Select
						enabled={isPending}
						style={{fontSize: 11.5, maxWidth: 185, opacity: isAdding ? 0.7 : 1}}
						options={validChildOptions.map(o=>({name: o.displayName, value: o.key}))}
						value={currentOption?.key ?? validChildOptions[0]?.key}
						onChange={val=>{
							const chosen = validChildOptions.find(o=>o.key == val);
							if (chosen) onUpdate(s=>{ s.childType = chosen.childType; s.childGroup = chosen.childGroup; s.polarity = chosen.polarity; });
						}}
					/>
				) : (
					<Text style={{fontSize: 11, fontWeight: "bold", opacity: 0.9}}>
						{currentOption?.displayName ?? `${suggestion.childType}${suggestion.polarity ? ` (${suggestion.polarity})` : ""}`}
					</Text>
				)}
				{suggestion.rationale && <InfoButton text={suggestion.rationale} style={{filter: "none", opacity: 0.85}}/>}
				<div style={{flex: 1}}/>
				{showEditor && (
					<>
						<Button
							p="1px 6px"
							text={suggestion.includeNote ? "− Note" : "+ Note"}
							enabled={isPending}
							title="Toggle optional note on this node"
							style={{fontSize: 11, background: "rgba(255,255,255,.25)", color: "white"}}
							onClick={()=>onUpdate(s=>s.includeNote = !s.includeNote)}
						/>
						<Button
							p="1px 8px"
							text={isAdding ? "Adding..." : "Add"}
							enabled={isPending && canUserAddChildren && suggestion.title.trim().length > 0}
							title={addChildBlockedReason ?? (!suggestion.title.trim() ? "Title cannot be empty" : "Add this single node as a child")}
							style={{fontSize: 11.5, fontWeight: "bold", background: "rgba(255,255,255,.88)", color: "rgb(30,30,30)"}}
							onClick={onAddSingleNode}
						/>
						<Button
							p="1px 6px"
							text="×"
							enabled={isPending}
							title="Dismiss suggestion"
							style={{fontSize: 12, background: "rgba(255,255,255,.35)", color: "rgb(30,30,30)"}}
							onClick={()=>onUpdate(s=>s.status = "dismissed")}
						/>
					</>
				)}
				{suggestion.status == "added" && (
					<>
						<Text style={{fontSize: 11, fontWeight: "bold", color: "rgb(180,255,190)"}}>Added ✓</Text>
						{suggestion.addedNodePath && (
							<>
								<Button p="1px 6px" text="Show" title="Scroll map to this node" style={{fontSize: 11, background: "rgba(255,255,255,.8)", color: "rgb(30,30,30)"}} onClick={()=>onShowAddedNode(suggestion.addedNodePath!)}/>
								<Button p="1px 6px" text="Target" title="Generate children under this node" style={{fontSize: 11, background: "rgba(255,255,255,.8)", color: "rgb(30,30,30)"}} onClick={()=>onTargetAddedNode(suggestion.addedNodePath!)}/>
							</>
						)}
					</>
				)}
			</Row>

			{showEditor ? (
				<TextArea
					instant={true}
					enabled={isPending}
					allowLineBreaks={false}
					autoSize={true}
					style={{width: "100%", fontSize: 12.5, lineHeight: 1.35, background: "rgba(255,255,255,.92)", color: "rgb(35,35,35)", borderRadius: 3, opacity: isAdding ? 0.72 : 1}}
					value={suggestion.title}
					onChange={val=>onUpdate(s=>s.title = val)}
				/>
			) : (
				<Div style={{fontSize: 12.5, lineHeight: 1.35, padding: "2px 3px", whiteSpace: "normal", wordBreak: "break-word"}}>{suggestion.title}</Div>
			)}

			{suggestion.includeNote && (showEditor ? (
				<TextArea
					instant={true}
					enabled={isPending}
					autoSize={true}
					placeholder="Optional note stored on the node..."
					style={{width: "100%", fontSize: 11.5, lineHeight: 1.35, background: "rgba(255,255,255,.92)", color: "rgb(35,35,35)", borderRadius: 3, opacity: isAdding ? 0.72 : 1}}
					value={suggestion.note}
					onChange={val=>onUpdate(s=>s.note = val)}
				/>
			) : suggestion.note ? (
				<Div style={{fontSize: 11, lineHeight: 1.35, padding: "1px 3px", opacity: 0.88, whiteSpace: "normal"}}>Note: {suggestion.note}</Div>
			) : null)}

			{suggestion.error && (
				<Div p="3px 5px" style={{fontSize: 11, background: "rgba(254,226,226,.95)", color: "rgb(153,27,27)", borderRadius: 3, whiteSpace: "normal"}}>
					{suggestion.error}
				</Div>
			)}
		</Column>
	);
});
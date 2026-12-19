import {
	allNewChildConfigs, CanGetBasicPermissions, CheckLinkIsValid, ChildGroup, DMap,
	GetDisplayTextForNewChildConfig, GetNodeChildrenL3, GetNodeDisplayText, GetNodeL3,
	GetUserPermissionGroups, globalRootNodeID, HasAdminPermissions, NewChildConfig,
	NodeL3, NodeType, PERMISSIONS, Polarity, User,
} from "dm_common";
import {CatchBail} from "mobx-graphlink";
import {SLMode} from "UI/@SL/SL.js";
import {LLMTreeContextData, LLMTreeNodeSummary, LLMValidChildOption} from "./LLMTypes.js";

const MAX_EXISTING_CHILDREN = 30;
const MAX_ANCESTORS = 12;

export function MakeChildOptionKey(childType: NodeType, childGroup: ChildGroup, polarity: Polarity | null): string {
	return `${childType}|${childGroup}|${polarity ?? "none"}`;
}

function FilterStandardConfigs(configs: NewChildConfig[], includeFreeform: boolean): NewChildConfig[] {
	return configs.filter(c=>{
		if (c.addWrapperArg || c.childType == NodeType.comment) return false;
		if (c.childType == NodeType.claim && c.polarity != null && !SLMode) return false;
		if (!includeFreeform && c.childGroup == ChildGroup.freeform) return false;
		return true;
	});
}

function PreferStructured(configs: NewChildConfig[]): NewChildConfig[] {
	const structured = FilterStandardConfigs(configs, false);
	return structured.length > 0 ? structured : FilterStandardConfigs(configs, true);
}

function ToValidChildOptions(parentNode: NodeL3, configs: NewChildConfig[]): LLMValidChildOption[] {
	const seenKeys = new Set<string>();
	const seenNames = new Set<string>();
	const options: LLMValidChildOption[] = [];
	for (const c of configs) {
		const polarity = c.polarity ?? null;
		const key = MakeChildOptionKey(c.childType, c.childGroup, polarity);
		if (seenKeys.has(key)) continue;
		seenKeys.add(key);
		let displayName = GetDisplayTextForNewChildConfig(parentNode, c, false, {});
		if (seenNames.has(displayName)) displayName = `${displayName} [${c.childGroup}]`;
		seenNames.add(displayName);
		options.push({key, childType: c.childType, childGroup: c.childGroup, polarity, displayName});
	}
	return options;
}

function SummarizeNode(node: NodeL3, path: string, map: DMap, allowBail = false): LLMTreeNodeSummary {
	let title = (allowBail ? GetNodeDisplayText(node, path, map) : CatchBail("", ()=>GetNodeDisplayText(node, path, map)))?.trim() ?? "";
	let note = node.current?.phrasing?.note?.trim() || null;

	// Single-premise arguments leave their own text_base empty (GetNodeDisplayText returns "True, because 🡫"),
	// because the substantive text lives on the child premise claim(s).
	if (node.type == NodeType.argument) {
		const ownText = node.current?.phrasing?.text_base?.trim() ?? "";
		const rawPremises = allowBail ? GetNodeChildrenL3(node.id, path) : CatchBail([], ()=>GetNodeChildrenL3(node.id, path));
		const premises = rawPremises.filter(c=>c != null && c.link?.group == ChildGroup.generic && c.type == NodeType.claim);
		const premiseTitles = premises.map(c=>(allowBail ? GetNodeDisplayText(c, `${path}/${c.id}`, map) : CatchBail("", ()=>GetNodeDisplayText(c, `${path}/${c.id}`, map)))?.trim() ?? "").filter(Boolean);
		if (premiseTitles.length > 0) {
			title = ownText ? `${ownText} (premises: ${premiseTitles.join("; ")})` : premiseTitles.join(" + ");
		}
		if (!note && premises.length == 1) note = premises[0].current?.phrasing?.note?.trim() || null;
	}

	return {
		id: node.id,
		type: node.type,
		group: node.link?.group ?? null,
		polarity: node.displayPolarity ?? node.link?.polarity ?? null,
		title: title || "(untitled)",
		note,
	};
}

export function BuildLLMTreeContext(map: DMap, targetPath: string, user: User | n, allowBail = false, prevContext?: LLMTreeContextData | null): LLMTreeContextData | null {
	if (!targetPath) return null;
	const targetNode = allowBail ? GetNodeL3(targetPath) : GetNodeL3.CatchBail(null, targetPath);
	if (targetNode == null) return null;

	const segments = targetPath.split("/").filter(Boolean);
	const ancestors: LLMTreeNodeSummary[] = [];
	for (let i = 0; i < segments.length - 1; i++) {
		const p = segments.slice(0, i + 1).join("/");
		const ancestor = allowBail ? GetNodeL3(p) : GetNodeL3.CatchBail(null, p);
		if (ancestor != null) ancestors.push(SummarizeNode(ancestor, p, map, allowBail));
	}

	const rawChildren = allowBail ? GetNodeChildrenL3(targetNode.id, targetPath) : CatchBail(null, ()=>GetNodeChildrenL3(targetNode.id, targetPath));
	const reusePrevChildren = rawChildren == null && prevContext?.targetNode.id == targetNode.id;
	const allChildren = rawChildren != null ? rawChildren.filter(c=>c != null && c.type != NodeType.comment) : [];
	const existingChildren = reusePrevChildren
		? prevContext!.existingChildren
		: allChildren.slice(0, MAX_EXISTING_CHILDREN).map(c=>SummarizeNode(c, `${targetPath}/${c.id}`, map, allowBail));
	const existingChildrenTotalCount = reusePrevChildren ? prevContext!.existingChildrenTotalCount : allChildren.length;

	const structuralConfigs = allNewChildConfigs.filter(c=>!c.addWrapperArg && CheckLinkIsValid(targetNode.type, c.childType, c.childGroup, c.polarity) == null);
	const validStructuralConfigs = FilterStandardConfigs(structuralConfigs, true);

	// Check user add-child permission directly instead of GetValidNewChildConfigsUnderParent,
	// which queries GetNodeLinks across every ChildGroup and bails/suspends on unexpanded nodes.
	const permissions = user != null
		? (allowBail ? GetUserPermissionGroups(user.id) : CatchBail(null, ()=>GetUserPermissionGroups(user.id)))
		: null;
	const canAddByPolicy = user != null
		? (allowBail ? PERMISSIONS.Node.AddChild(user.id, targetNode) : CatchBail(null, ()=>PERMISSIONS.Node.AddChild(user.id, targetNode)))
		: false;
	const permissionStillLoading = user != null && (permissions === null || canAddByPolicy === null);
	const blockedByGlobalRoot = targetNode.id == globalRootNodeID && permissions != null && !HasAdminPermissions(permissions);
	const userPermitted = user != null && (
		permissionStillLoading || (CanGetBasicPermissions(permissions) && canAddByPolicy === true && !blockedByGlobalRoot)
	);

	const canUserAddChildren = userPermitted && validStructuralConfigs.length > 0;
	const addChildBlockedReason = user == null
		? "Sign in to add suggested nodes to this map."
		: !userPermitted
			? "Your account does not have permission to add children under this node."
			: validStructuralConfigs.length == 0
				? "No child node types can be added under this node."
				: null;

	const activeConfigs = PreferStructured(structuralConfigs);

	return {
		mapName: map.name,
		targetNode: SummarizeNode(targetNode, targetPath, map, allowBail),
		ancestors: ancestors.slice(-MAX_ANCESTORS),
		existingChildren,
		existingChildrenTotalCount,
		validChildOptions: ToValidChildOptions(targetNode, activeConfigs),
		canUserAddChildren,
		addChildBlockedReason,
	};
}

function FormatNodeLabel(n: LLMTreeNodeSummary): string {
	const parts = [n.type, n.polarity, n.group && n.group != ChildGroup.generic ? n.group : null].filter(Boolean);
	return `[${parts.join(", ")}]`;
}

export function BuildSystemPrompt(ctx: LLMTreeContextData): string {
	const ancestorLines = ctx.ancestors.length > 0
		? ctx.ancestors.map((a, i)=>`${"  ".repeat(i)}- ${FormatNodeLabel(a)} ${a.title}`).join("\n")
		: "(target node is the map root)";

	const childrenLines = ctx.existingChildren.length > 0
		? ctx.existingChildren.map(c=>`- ${FormatNodeLabel(c)} ${c.title}${c.note ? ` (note: ${c.note})` : ""}`).join("\n")
		: "(none yet)";
	const moreLine = ctx.existingChildrenTotalCount > ctx.existingChildren.length
		? `\n... and ${ctx.existingChildrenTotalCount - ctx.existingChildren.length} more existing children not shown.`
		: "";

	const allowedLines = ctx.validChildOptions
		.map(o=>`- childType: "${o.childType}", childGroup: "${o.childGroup}", polarity: ${o.polarity ? `"${o.polarity}"` : "null"} // ${o.displayName}`)
		.join("\n");

	return [
		"You are an expert critical-thinking and argument-mapping assistant for Debate Map (a structured, single-sentence claim/argument tree).",
		"Suggest ONLY candidate NEW CHILD NODES under the target node so a human reviewer can inspect and add them one by one.",
		"",
		"### Rules",
		"- Each `title` must be ONE concise, standalone sentence (no bullets, numbering, or line breaks).",
		"- For `argument` suggestions, `title` is the main premise claim of the argument.",
		"- Avoid repeating or closely paraphrasing existing children.",
		"- Every suggestion MUST match one of the Allowed Child Configurations below.",
		"",
		`### Tree Context (Map: ${ctx.mapName})`,
		"Ancestors (root -> parent):",
		ancestorLines,
		"",
		`Target node: ${FormatNodeLabel(ctx.targetNode)} ${ctx.targetNode.title}${ctx.targetNode.note ? `\nTarget node note: ${ctx.targetNode.note}` : ""}`,
		"",
		`Existing direct children (${ctx.existingChildrenTotalCount}):`,
		`${childrenLines}${moreLine}`,
		"",
		"### Allowed Child Configurations",
		allowedLines || "(none)",
		"",
		"### Required Output Format",
		"Return ONLY a valid JSON object (no extra prose):",
		'{"summary":"Brief 1-sentence summary","suggestions":[{"action":"add_child","childType":"...","childGroup":"...","polarity":"supporting"|"opposing"|null,"title":"Single concise sentence","note":"Optional brief note or empty string","rationale":"1-sentence reason for the human reviewer"}]}',
	].join("\n");
}
import {GetNodeL3, ChildOrdering, MapView, NodeL3, GetPathNodeIDs, DMap, ChildLayout, GetChildLayout_Final, NodeType, IsSLModeOrLayout, GetMap, GetNodeChildrenL3, ChildGroup, SearchUpFromNodeForNodeMatchingX, NodeLabel} from "dm_common";
import {observable} from "mobx";
import {CreateAccessor} from "mobx-graphlink";
import {store} from "Store";
import {AssertUnreachable, O, StoreAction} from "web-vcore";
import {Assert, CreateStringEnum, GetEntries, GetPercentFromXToY, emptyArray} from "js-vextensions";
import {DataExchangeFormat, ImportResource} from "Utils/DataFormats/DataExchangeFormat.js";
import {GetOpenMapID} from "Store/main.js";
import {MapState} from "./maps/mapStates/@MapState.js";
import {GetMapView, GetNodeView} from "./maps/mapViews/$mapView.js";
import {GetPlaybackInfo} from "./maps/mapStates/PlaybackAccessors/Basic.js";
import {GetPathVisibilityInfoAfterEffects, GetPlaybackEffects} from "./maps/mapStates/PlaybackAccessors/ForEffects.js";
import {SubtreeIncludeKeys, SubtreeOperation} from "../../UI/@Shared/Maps/Node/NodeUI_Menu/Dialogs/SubtreeOps/SubtreeOpsStructs.js";
import {ignore, version} from "mobx-sync";

export enum RatingPreviewType {
	none = "none",
	bar_average = "bar_average",
	//bar_median = "bar_median",
	chart = "chart",
}

export class MapsState {
	// @Oervable maps = observable.map<string, MapState>();
	// @ref(MapState_) maps = {} as {[key: string]: MapState};
	// @map(MapState_) maps = observable.map<string, MapState>();
	// @O accessor maps = {} as ObservableMap<string, MapState>;
	@O @version(3) accessor mapStates = observable.map<string, MapState>(); // v3: entries persisted before the collectFieldsReplacer fix (see Root.tsx) are just {} and crash on restore, so discard them
	/* ACTEnsureMapStateInit(mapID: string) {
		if (this.maps.get(mapID)) return;
		this.maps.set(mapID, new MapState());
	} */
	@O @version(3) accessor mapViews = observable.map<string, MapView>(); // v3: same reason as mapStates

	@O accessor nodeLastAcknowledgementTimes = observable.map<string, number>();
	@O @ignore accessor currentNodeBeingAdded_path: string|n;

	// openMap: number;

	@O accessor copiedNodePath: string|n;
	@O accessor copiedNodePath_asCut: boolean;

	@O accessor lockMapScrolling = true;
	@O accessor initialChildLimit = 5;
	@O accessor childOrdering: ChildOrdering | undefined;
	@O accessor showReasonScoreValues = false;
	@O accessor autoExpandNewNodes = true;
	@O accessor showCloneHistoryButtons = false;
	@O accessor toolbarRatingPreviews = RatingPreviewType.chart;
	@O @ignore accessor forcedExpand = false;
	@O accessor forcedExpand_depth = 1;
	@O @ignore accessor screenshotMode = false;
	@O @ignore accessor fastScrollMode = false;
	//@O accessor nodeLeftBoxEnabled = false;
	// needs cleanup/formalization to be recommendable, but needed atm for some SL use-cases
	@O @version(2) accessor nodeStyleRules = [] as NodeStyleRule[];

	// node panels
	@O accessor detailsPanel = new DetailsPanelState();
	@O accessor tagsPanel = new TagsPanelState();
	@O accessor addChildDialog = new AddChildDialogState();
	@O accessor importSubtreeDialog = new ImportSubtreeDialogState();
	@O accessor subtreeOperationsDialog = new SubtreeOperationsDialogState();
}

export class NodeStyleRule {
	constructor(data?: Partial<NodeStyleRule>) {
		Object.assign(this, data);
	}

	@O accessor enabled = true;

	@O accessor ifType: NodeStyleRule_IfType;
	@O.ref accessor if_lastEditorIs: NodeStyleRuleComp_LastEditorIs;
	@O.ref accessor if_accessPolicyDoesNotMatch: NodeStyleRuleComp_AccessPolicyDoesNotMatch;
	@O.ref accessor if_hasLabel: NodeStyleRuleComp_HasLabel;

	@O accessor thenType: NodeStyleRule_ThenType;
	@O accessor then_setBackgroundColor: NodeStyleRuleComp_SetBackgroundColor;

	// need Partial<NodeL3>, since can be called from GetNodeColor
	DoesIfCheckPass(node: Partial<NodeL3>, nodeLabels?: NodeLabel[]) {
		if (this.ifType == NodeStyleRule_IfType.lastEditorIs) {
			return node.current?.creator != null && node.current?.creator == this.if_lastEditorIs.user;
		}
		if (this.ifType == NodeStyleRule_IfType.accessPolicyDoesNotMatch) {
			return node.accessPolicy && !this.if_accessPolicyDoesNotMatch.policyIDs.includes(node.accessPolicy);
		}
		if (this.ifType == NodeStyleRule_IfType.hasLabel) {
			return nodeLabels && nodeLabels.some(nodeLabel=>nodeLabel.label === this.if_hasLabel.label && nodeLabel.nodeId === node.id);
		}
		AssertUnreachable(this.ifType);
	}
}

export enum NodeStyleRule_IfType {
	"lastEditorIs" = "lastEditorIs",
	"accessPolicyDoesNotMatch" = "accessPolicyDoesNotMatch",
	"hasLabel" = "hasLabel",
}

export const NodeStyleRule_IfType_displayTexts = {
	[NodeStyleRule_IfType.lastEditorIs]: "node's last editor is",
	[NodeStyleRule_IfType.accessPolicyDoesNotMatch]: "node's access-policy does not match",
	[NodeStyleRule_IfType.hasLabel]: "node has label",
};

export class NodeStyleRuleComp_LastEditorIs {
	user: string;
}

export class NodeStyleRuleComp_AccessPolicyDoesNotMatch {
	policyIDs: (string|null)[] = [];
}

export class NodeStyleRuleComp_HasLabel {
	label: string
}

export enum NodeStyleRule_ThenType {
	"setBackgroundColor" = "setBackgroundColor",
}
export const NodeStyleRule_ThenType_displayTexts = {
	[NodeStyleRule_ThenType.setBackgroundColor]: "set node's background color to",
};
export class NodeStyleRuleComp_SetBackgroundColor {
	color: string;
}

export enum DetailsPanel_Subpanel {
	text = "text",
	attachments = "attachments",
	permissions = "permissions",
	others = "others",
}
export class DetailsPanelState {
	@O accessor subpanel = DetailsPanel_Subpanel.text;
}

export enum TagsPanel_Subpanel {
	"basic" = "basic",
	"advanced" = "advanced",
}
export class TagsPanelState {
	@O accessor subpanel = TagsPanel_Subpanel.basic;
}

export class AddChildDialogState {
	@O accessor advanced = false;
}

export class ImportSubtreeDialogState {
	@O accessor sourceType = DataExchangeFormat.json_cg;
	@O accessor autoSearchByTitle = true;
	@O accessor showAutoInsertTools = true;
	@O accessor autoInsert_interval = 1000;
	//@O accessor hideFoundEntries = false;
	@O accessor accessPolicyOverride: string|n;

	@O @ignore accessor selectedImportResources = new Set<ImportResource>();
	@O @ignore accessor selectFromIndex = -1;

	/*@O accessor importRatings = false;
	@O accessor importRatings_userIDsStr = "";*/
}

export enum ExportRetrievalMethod {
	"server" = "server",
	"client" = "client",
}
export class SubtreeOperationsDialogState {
	@O accessor retrievalMethod = ExportRetrievalMethod.server;
	@O accessor maxExportDepth = 5;
	@O accessor operation = SubtreeOperation.export;
	@O @version(2) accessor targetFormat = DataExchangeFormat.json_dm;

	// export
	@O @ignore accessor export_includeKeys = new SubtreeIncludeKeys();

	// set access policy
	//@O @ignore accessor setPolicy_oldParentCounts = [] as number[];
	@O @ignore accessor setPolicy_oldAccessPolicies = [] as string[];
	@O @ignore accessor setPolicy_newPolicyID: string|n;

	// delete
}

export const GetLastAcknowledgementTime = CreateAccessor({ctx: 1}, function(nodeID: string) {
	return this.store.main.maps.nodeLastAcknowledgementTimes.get(nodeID) || 0;
});

/* export const GetLastAcknowledgementTime2 = StoreAccessor((nodeID: string) => {
	GetCopiedNodePath();
	return State('main', 'nodeLastAcknowledgementTimes', nodeID) as number || 0;
}); */

export const GetCopiedNodePath = CreateAccessor({ctx: 1}, function() {
	return this.store.main.maps.copiedNodePath;
});
export const GetCopiedNode = CreateAccessor(()=>{
	const path = GetCopiedNodePath();
	if (!path) return null;
	return GetNodeL3(path);
});

export const GetPathsRevealedAtAnyPointByPlayback = CreateAccessor((): string[]=>{
	const effects = GetPlaybackEffects();
	//const mapRootNodeID = nodeIDsInPath[0];
	const map = GetMap(GetOpenMapID());
	const mapRootNodeID = map?.rootNode;
	if (mapRootNodeID == null) return emptyArray;

	const visibilityInfo = GetPathVisibilityInfoAfterEffects([mapRootNodeID], effects);
	return Object.keys(visibilityInfo?.pathRevealTimes_first ?? {});
});

const idChars = "-0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ_abcdefghijklmnopqrstuvwxyz".split("");
export const UseForcedExpandForPath = CreateAccessor((path: string, forLayoutHelperMap: boolean)=>{
	const nodeIDsInPath = GetPathNodeIDs(path);
	const pathHasCycle = nodeIDsInPath.Distinct().length != nodeIDsInPath.length;
	if (pathHasCycle) return false; // never force-expand a path that has a cycle

	const crawlerFocusPath = GetDebateMapCrawlerFocusPath();
	// crawler routes expand only their url path, regardless of saved map state.
	if (crawlerFocusPath) return path == crawlerFocusPath || crawlerFocusPath.startsWith(`${path}/`);

	//if (forLayoutHelperMap) return true;
	if (forLayoutHelperMap) {
		// optimization; have layout-helper map only force-expand nodes that are shown at some point during the active playback/timeline (helpful for huge maps, for which each video only shows a portion)
		const pathsRevealedAtAnyPointByPlayback = GetPathsRevealedAtAnyPointByPlayback();
		//const pathsRevealedAtAnyPointByPlayback = GetPathsRevealedAtAnyPointByPlayback.CatchBail([] as string[]); // if this info is still loading, don't let it hold up rest of function
		if (pathsRevealedAtAnyPointByPlayback.some(a=>a.startsWith(`${path}/`))) return true;
	}

	const uiState = store.main.maps;
	if (uiState.forcedExpand) {
		const pathNodeIDs = GetPathNodeIDs(path);
		const depth = pathNodeIDs.length;

		// if we haven't reached the "layer" of the target/expand-to depth yet, then force-expand
		// (we use "<" rather than "<=", because "force expanding" the node at depth X-1 is sufficient to "reach" displaying of all nodes at target depth X)
		if (depth < uiState.forcedExpand_depth.FloorTo(1)) return true;

		// if instead we've reached the correct layer, then use the "fractional depth" of this node (based on id's first-char) to determine whether we force-expand this node
		if (uiState.forcedExpand_depth != uiState.forcedExpand_depth.FloorTo(1)) {
			const nodeID = nodeIDsInPath.Last();
			const fractionalPosition = idChars.indexOf(nodeID[0]) / (idChars.length - 1);
			const fractionalLimit = uiState.forcedExpand_depth - uiState.forcedExpand_depth.FloorTo(1);
			if (fractionalPosition < fractionalLimit) return true;
		}
	}
	return false;
});

export const GetDebateMapCrawlerFocusPath = CreateAccessor(()=>{
	if (!store.main.internalCrawlerMode) return null;
	const map = GetMap(GetOpenMapID()); // null outside the debates and global pages
	const rootNodeID = map?.rootNode;
	if (rootNodeID == null) return null;

	const focusedNodePath = store.main.debates.focusedNodePath; // shared by the global map, the crawler only ever has one map open
	const focusedNodeIDs = focusedNodePath?.split("/").filter(a=>a) ?? [];
	return [rootNodeID, ...focusedNodeIDs].join("/");
});

const CrawlerPathNodeMatchesRoot = (nodeID: string, rootNodeID: string)=>nodeID == rootNodeID;
export const GetDebateMapCrawlerCanonicalFocusPath = CreateAccessor((rootNodeID: string, focusedNodeID: string): string|null=>{
	if (focusedNodeID == rootNodeID) return "";

	const fullPath = SearchUpFromNodeForNodeMatchingX.CatchBail(null, focusedNodeID, CrawlerPathNodeMatchesRoot, rootNodeID);
	if (fullPath == null) return null;
	return fullPath.split("/").slice(1).join("/");
});

const crawlerLargeDisplayedGroupSize = 10;
const crawlerDisplayedChildGroups = [ChildGroup.generic, ChildGroup.truth, ChildGroup.relevance, ChildGroup.freeform];
const GetDebateMapCrawlerDisplayedGroupSize = CreateAccessor((path: string): number|null=>{
	// group size as the crawler shows it (argument premises count too)
	const node = GetNodeL3(path);
	if (node == null) return null;

	const children = GetNodeChildrenL3.CatchBail(null, node.id, path);
	if (children == null) return null;
	const displayedChildren = children.filter(child=>{
		const group = child.link?.group;
		return group != null && crawlerDisplayedChildGroups.includes(group);
	});

	let result = displayedChildren.length;
	for (const child of displayedChildren) {
		if (child.type != NodeType.argument) continue;
		const premises = GetNodeChildrenL3.CatchBail(null, child.id, `${path}/${child.id}`);
		if (premises == null) return null;
		result += premises.filter(premise=>premise.link?.group == ChildGroup.generic).length;
	}
	return result;
});

export const GetDebateMapCrawlerTrimmedPathChildID = CreateAccessor((parentPath: string)=>{
	const focusPath = GetDebateMapCrawlerFocusPath();
	if (focusPath == null || parentPath == focusPath || !focusPath.startsWith(`${parentPath}/`)) return null;

	const parentDepth = GetPathNodeIDs(parentPath).length - 1;
	const displayedGroupSize = GetDebateMapCrawlerDisplayedGroupSize(parentPath);
	if (displayedGroupSize == null || displayedGroupSize < crawlerLargeDisplayedGroupSize) return null;
	return GetPathNodeIDs(focusPath)[parentDepth + 1];
});

export class ChildLimitInfo {
	constructor(data: Partial<ChildLimitInfo>) { Object.assign(this, data); }

	direction: "up" | "down";
	adjustDelta: number;

	showTarget_initial: number;
	showTarget_min: number;
	/** Generally this equals the number of children that actually exist at this location atm -- but can be higher, if "show all children" is active here. */
	showTarget_max: number;
	/** ie. the number of children that are "trying to be shown" currently */
	showTarget_actual: number;

	childCount: number;
	childCountShowing: number;
	crawlerPathTrimmed: boolean;

	ShowMore_NewLimit() {
		return (this.showTarget_actual + this.adjustDelta).KeepBetween(this.showTarget_min, this.showTarget_max);
	}
	// todo: maybe have this function "preserve offset from initial-target that's a multiple of the delta"
	ShowLess_NewLimit() {
		return (this.showTarget_actual - this.adjustDelta).KeepBetween(this.showTarget_min, this.showTarget_max);
	}

	HaveShowMoreButtonEnabled() {
		//return this.childCountTryingToShow < this.showLimit_max && this.childrenActuallyShowing < this.showLimit_max;
		return this.ShowMore_NewLimit() != this.showTarget_actual;
	}
	HaveShowLessButtonEnabled() {
		//return this.childCountTryingToShow > this.showLimit_min && this.childrenActuallyShowing > this.showLimit_min;
		return this.ShowLess_NewLimit() != this.showTarget_actual;
	}

	ShouldLimitBarShow() {
		if (this.crawlerPathTrimmed) return this.childCountShowing < this.childCount;
		return this.HaveShowMoreButtonEnabled() || this.HaveShowLessButtonEnabled();
	}
}
export const GetChildLimitInfoAtLocation = CreateAccessor({ctx: 1}, function(map: DMap, forLayoutHelperMap: boolean, parentNode: NodeL3, parentPath: string, direction: "up" | "down", childCount: number, crawlerPathChildShowing: boolean|n): ChildLimitInfo {
	if (crawlerPathChildShowing != null) { // crawler slice trimming, only the path child shows and the bar just reports the hidden rest
		const childCountShowing = Number(crawlerPathChildShowing);
		return new ChildLimitInfo({direction, adjustDelta: 0, showTarget_initial: childCountShowing, showTarget_min: childCountShowing, showTarget_max: childCount, showTarget_actual: childCountShowing, childCount, childCountShowing, crawlerPathTrimmed: true});
	}
	// if the map's root node, show all children
	const showAll_regular = parentNode.id == map.rootNode; //|| parentNode.type == NodeType.argument;
	const showAll_forForcedExpand = UseForcedExpandForPath(parentPath, forLayoutHelperMap);
	const showAll_forForcedExpand_vertical_forPlayback = GetPlaybackInfo() != null && !forLayoutHelperMap; // if playback is active, do forced vertical-expand (ie. no child-limit-bar) for all nodes in main map-ui
	const showAll_forInternalCrawler = store.main.internalCrawlerMode; // in crawler mode, render every child link on visible nodes(so crawler doesnt has to click to expand each node, which would be slow and tedious)
	const showAll = showAll_regular || showAll_forForcedExpand || showAll_forForcedExpand_vertical_forPlayback || showAll_forInternalCrawler;

	const parentNodeView = GetNodeView(map.id, parentPath);
	const childLayout = GetChildLayout_Final(parentNode.current, map);
	const adjustDelta = childLayout == ChildLayout.slStandard && parentNode.type == NodeType.argument ? 5 : 3;

	let showTarget_initial = this.store.main.maps.initialChildLimit;
	if (parentNode.type == NodeType.argument && childCount > 1) {
		// in sl-layout, multi-premise args are wanted to start out showing no children (requiring click on child-limit expand button to see premises); in regular dm-layout, they start showing first 2 premises
		showTarget_initial = IsSLModeOrLayout(childLayout) ? 0 : 2;
	}
	const showTarget_min = showAll ? 1_000_000 : showTarget_initial.KeepAtMost(childCount); // we can't have the target-min be greater than the actual child-count (else messes up display logic)
	const showTarget_max = showAll ? 1_000_000 : childCount;

	const showLimit_actual = (showAll ? 1_000_000 : null) ?? (parentNodeView?.[`childLimit_${direction}`] ?? showTarget_initial).KeepBetween(showTarget_min, showTarget_max);
	const childCountShowing = showLimit_actual.KeepAtMost(childCount);
	return new ChildLimitInfo({direction, adjustDelta, showTarget_initial, showTarget_min, showTarget_max, showTarget_actual: showLimit_actual, childCount, childCountShowing, crawlerPathTrimmed: false});
});

// actions
// ==========

export const ACTEnsureMapStateInit = StoreAction((mapID: string)=>{
	if (!store.main.maps.mapStates.has(mapID)) {
		store.main.maps.mapStates.set(mapID, new MapState());
	}
	if (GetMapView(mapID) == null) {
		store.main.maps.mapViews.set(mapID, new MapView());
		store.main.maps.mapViews.get(mapID)!.rootNodeViews = {}; // for some reason this is needed
	}
	return {
		mapState: store.main.maps.mapStates.get(mapID),
		mapView: GetMapView(mapID),
	};
});

// the broadcast-channel allows us to easily replicate the node-copy operation in other tabs, enabling easy copy-paste between tabs
var ACTCopyNode_broadcastChannel = g.BroadcastChannel != null ? new BroadcastChannel("ACTCopyNode_broadcastChannel") : null;
if (ACTCopyNode_broadcastChannel) {
	ACTCopyNode_broadcastChannel.onmessage = (ev: MessageEvent)=>{
		const {path, asCut} = ev.data as {path: string, asCut: boolean};
		ACTCopyNode(path, asCut, false);
	};
}
export const ACTCopyNode = StoreAction((path: string|n, asCut: boolean, broadcastToOtherTabs = true)=>{
	store.main.maps.copiedNodePath = path;
	store.main.maps.copiedNodePath_asCut = asCut;
	if (broadcastToOtherTabs && ACTCopyNode_broadcastChannel) {
		ACTCopyNode_broadcastChannel.postMessage({path, asCut});
	}
});

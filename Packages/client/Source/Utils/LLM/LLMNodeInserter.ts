import {GetValidNewChildConfigsUnderParent, Me, MeID, NewChildConfig, NodeType} from "dm_common";
import {GetAsync} from "mobx-graphlink";
import {store} from "Store";
import {ACTNodeExpandedSet} from "Store/main/maps/mapViews/$mapView.js";
import {AddChildHelper} from "UI/@Shared/Maps/Node/NodeUI_Menu/Dialogs/AddChildDialog.js";
import {RunInAction} from "web-vcore";
import {LLMChildSuggestion} from "./LLMTypes.js";

/** Inserts a single reviewed LLM suggestion as a child node via Debate Map's standard AddChildHelper. */
export async function InsertSingleLLMSuggestion(
	mapID: string,
	parentPath: string,
	suggestion: LLMChildSuggestion,
): Promise<{addedNodePath: string}> {
	const userID = MeID();
	if (userID == null) throw new Error("You must be signed in to add nodes.");

	const cleanTitle = suggestion.title.replace(/\r?\n+/g, " ").trim();
	if (!cleanTitle) throw new Error("Node title cannot be empty.");

	const parentID = parentPath.split("/").Last();
	const config: NewChildConfig | undefined = await GetAsync(()=>
		GetValidNewChildConfigsUnderParent(parentID, Me()).find(c=>
			c.childType == suggestion.childType &&
			c.childGroup == suggestion.childGroup &&
			(c.polarity ?? null) == (suggestion.polarity ?? null) &&
			!c.addWrapperArg,
		),
	);
	if (config == null) {
		throw new Error("This child type/polarity is not permitted under the target node (check permissions or adjust the child type).");
	}

	const helper = new AddChildHelper({parentPath, config, title: cleanTitle, userID, mapID});
	await GetAsync(()=>helper.Prepare());

	// AddChildHelper puts category child claims only in text_question, leaving text_base empty for base-form views
	if (config.childType == NodeType.claim && !helper.node_revision.phrasing.text_base?.trim()) {
		helper.node_revision.phrasing.text_base = cleanTitle;
		if (!cleanTitle.endsWith("?")) helper.node_revision.phrasing.text_question = undefined;
	}

	if (suggestion.includeNote && suggestion.note.trim()) {
		const targetRev = config.childType == NodeType.argument ? helper.subNode_revision : helper.node_revision;
		if (targetRev) targetRev.phrasing.note = suggestion.note.trim();
	}

	let runResult: {argumentNodeID?: string, nodeID?: string};
	try {
		runResult = await helper.Apply({expandSelf: true});
	} finally {
		if (store.main.maps.currentNodeBeingAdded_path != null) {
			RunInAction("InsertSingleLLMSuggestion.cleanup", ()=>store.main.maps.currentNodeBeingAdded_path = null);
		}
	}

	ACTNodeExpandedSet({mapID, path: parentPath, expanded: true, resetSubtree: false});
	const addedNodeID = config.childType == NodeType.argument ? runResult.argumentNodeID : runResult.nodeID;
	if (!addedNodeID) throw new Error("Server did not return an ID for the newly added node.");
	return {addedNodePath: `${parentPath}/${addedNodeID}`};
}
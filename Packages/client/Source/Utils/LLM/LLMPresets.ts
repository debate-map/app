import {ChildGroup, NodeType, Polarity} from "dm_common";
import {LLMPromptPreset, LLMTreeContextData} from "./LLMTypes.js";

export function GetPresetsForContext(ctx: LLMTreeContextData | null): LLMPromptPreset[] {
	const presets: LLMPromptPreset[] = [];
	const options = ctx?.validChildOptions ?? [];
	const has = (type: NodeType, group: ChildGroup, polarity?: Polarity)=>
		options.some(o=>o.childType == type && o.childGroup == group && (polarity == null || o.polarity == polarity));

	const hasProTruth = has(NodeType.argument, ChildGroup.truth, Polarity.supporting);
	const hasConTruth = has(NodeType.argument, ChildGroup.truth, Polarity.opposing);

	if (hasProTruth && hasConTruth) {
		presets.push({id: "balanced_pro_con", label: "Pro & Con", shortDescription: "2-3 supporting and 2-3 opposing arguments", prompt: "Suggest 2-3 supporting and 2-3 opposing arguments."});
	}
	if (hasProTruth) {
		presets.push({id: "supporting_args", label: "Pro", shortDescription: "3-4 supporting arguments", prompt: "Suggest 3-4 strong supporting arguments."});
	}
	if (hasConTruth) {
		presets.push({id: "opposing_args", label: "Con", shortDescription: "3-4 opposing arguments", prompt: "Suggest 3-4 strong opposing arguments."});
	}
	if (hasProTruth && hasConTruth && (ctx?.existingChildrenTotalCount ?? 0) > 0) {
		presets.push({id: "steelman_gaps", label: "Fill Gaps", shortDescription: "Missing angles or underrepresented side", prompt: "Suggest 3-4 missing arguments, focusing on the underrepresented side."});
	}

	if (ctx?.targetNode.type == NodeType.argument) {
		if (has(NodeType.argument, ChildGroup.relevance, Polarity.opposing)) {
			presets.push({id: "relevance_con", label: "Relevance −", shortDescription: "Challenge whether this supports its parent", prompt: "Suggest 3-4 relevance objections challenging whether this establishes its parent claim."});
		}
		if (has(NodeType.argument, ChildGroup.relevance, Polarity.supporting)) {
			presets.push({id: "relevance_pro", label: "Relevance +", shortDescription: "Strengthen why this argument matters", prompt: "Suggest 2-3 supporting relevance arguments."});
		}
		if (has(NodeType.claim, ChildGroup.generic)) {
			presets.push({id: "missing_premises", label: "Premises", shortDescription: "Unstated premises needed for this argument", prompt: "Suggest 2-3 missing implicit premise claims."});
		}
	} else {
		if (has(NodeType.claim, ChildGroup.generic)) {
			presets.push({id: "key_claims", label: "Claims", shortDescription: "Central debatable claims", prompt: "Suggest 4-5 central, well-scoped claims."});
		}
		if (has(NodeType.category, ChildGroup.generic)) {
			presets.push({id: "subcategories", label: "Sub-categories", shortDescription: "Organize into sub-topics", prompt: "Suggest 3-5 distinct sub-categories."});
		}
		if (has(NodeType.multiChoiceQuestion, ChildGroup.generic)) {
			presets.push({id: "open_questions", label: "Questions", shortDescription: "Open multi-choice questions", prompt: "Suggest 3-4 open multi-choice questions."});
		}
	}

	if (presets.length == 0) {
		presets.push({id: "general_children", label: "Children", shortDescription: "Suggest relevant child nodes", prompt: "Suggest 3-4 distinct child nodes."});
	}
	return presets;
}
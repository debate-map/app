import {ChildGroup, NodeType, Polarity} from "dm_common";
import {LLMChildSuggestion, LLMValidChildOption} from "./LLMTypes.js";

export type ParsedLLMSuggestions = {
	assistantSummary: string,
	suggestions: LLMChildSuggestion[],
	warnings: string[],
};

const POLARITY_MAP: Record<string, Polarity> = {
	supporting: Polarity.supporting, pro: Polarity.supporting, support: Polarity.supporting, for: Polarity.supporting, positive: Polarity.supporting, "+": Polarity.supporting,
	opposing: Polarity.opposing, con: Polarity.opposing, oppose: Polarity.opposing, against: Polarity.opposing, negative: Polarity.opposing, "-": Polarity.opposing,
};

const NODE_TYPE_MAP: Record<string, NodeType> = {
	argument: NodeType.argument, arg: NodeType.argument, pro: NodeType.argument, con: NodeType.argument,
	claim: NodeType.claim, premise: NodeType.claim, thesis: NodeType.claim, statement: NodeType.claim,
	category: NodeType.category, subcategory: NodeType.category, topic: NodeType.category,
	package: NodeType.package,
	multichoicequestion: NodeType.multiChoiceQuestion, question: NodeType.multiChoiceQuestion, openquestion: NodeType.multiChoiceQuestion,
};

const CHILD_GROUP_MAP: Record<string, ChildGroup> = {
	generic: ChildGroup.generic, premise: ChildGroup.generic,
	truth: ChildGroup.truth, relevance: ChildGroup.relevance, freeform: ChildGroup.freeform,
};

function ExtractJsonCandidate(raw: string): string {
	const cleaned = raw.replace(/<think>[\s\S]*?<\/think>/gi, "").trim();
	const fence = cleaned.match(/```(?:json)?\s*([\s\S]*?)```/i);
	if (fence?.[1]) return fence[1].trim();

	const objStart = cleaned.indexOf("{"), objEnd = cleaned.lastIndexOf("}");
	const arrStart = cleaned.indexOf("["), arrEnd = cleaned.lastIndexOf("]");
	if (objStart != -1 && objEnd > objStart && (arrStart == -1 || objStart < arrStart)) {
		return cleaned.slice(objStart, objEnd + 1);
	}
	if (arrStart != -1 && arrEnd > arrStart) {
		return cleaned.slice(arrStart, arrEnd + 1);
	}
	return cleaned;
}

function SanitizeTitle(raw: string): string {
	return raw
		.replace(/\r?\n+/g, " ")
		.replace(/^\s*(?:[-*•]+|\d+[.)])\s+/, "")
		.replace(/\s+/g, " ")
		.trim();
}

function ResolveValidOption(rawType: unknown, rawGroup: unknown, rawPolarity: unknown, validOptions: LLMValidChildOption[]) {
	if (validOptions.length == 0) return null;
	const type = rawType != null ? NODE_TYPE_MAP[String(rawType).trim().toLowerCase().replace(/[\s_-]/g, "")] ?? null : null;
	const group = rawGroup != null ? CHILD_GROUP_MAP[String(rawGroup).trim().toLowerCase()] ?? null : null;
	const polarity = rawPolarity != null ? POLARITY_MAP[String(rawPolarity).trim().toLowerCase()] ?? null : null;

	const exact = validOptions.find(o=>o.childType == type && o.childGroup == group && o.polarity == polarity);
	if (exact) return {option: exact, adjusted: false};

	const byTypePol = type != null ? validOptions.find(o=>o.childType == type && o.polarity == polarity) : undefined;
	if (byTypePol) return {option: byTypePol, adjusted: group != null && group != byTypePol.childGroup};

	const byPol = polarity != null ? validOptions.find(o=>o.polarity == polarity) : undefined;
	if (byPol) return {option: byPol, adjusted: true};

	const byType = type != null ? validOptions.find(o=>o.childType == type) : undefined;
	if (byType) return {option: byType, adjusted: true};

	return {option: validOptions[0], adjusted: true};
}

let nextSuggestionID = 0;

export function ParseLLMResponse(rawContent: string, validOptions: LLMValidChildOption[]): ParsedLLMSuggestions {
	if (!rawContent?.trim()) throw new Error("The LLM returned an empty response.");

	let parsed: any;
	try {
		parsed = JSON.parse(ExtractJsonCandidate(rawContent));
	} catch (ex: any) {
		throw new Error(`Could not parse JSON from LLM response: ${ex?.message ?? String(ex)}`);
	}

	const assistantSummary = typeof parsed?.summary == "string"
		? parsed.summary.trim()
		: typeof parsed?.message == "string"
			? parsed.message.trim()
			: "";
	const rawList: any[] = Array.isArray(parsed)
		? parsed
		: parsed?.suggestions ?? parsed?.children ?? parsed?.nodes ?? parsed?.items ?? [];

	if (!Array.isArray(rawList) || rawList.length == 0) {
		throw new Error("LLM response JSON did not contain any suggestions.");
	}

	let adjustedCount = 0;
	const suggestions: LLMChildSuggestion[] = [];
	for (const item of rawList) {
		if (!item || typeof item != "object") continue;
		const title = SanitizeTitle(String(item.title ?? item.text ?? item.claim ?? ""));
		if (!title) continue;

		const resolved = ResolveValidOption(
			item.childType ?? item.type ?? item.nodeType,
			item.childGroup ?? item.group,
			item.polarity ?? item.side ?? item.stance,
			validOptions,
		);
		if (!resolved) continue;
		if (resolved.adjusted) adjustedCount++;

		suggestions.push({
			id: `llm_sug_${Date.now()}_${++nextSuggestionID}`,
			action: "add_child",
			childType: resolved.option.childType,
			childGroup: resolved.option.childGroup,
			polarity: resolved.option.polarity,
			title,
			note: typeof item.note == "string" ? item.note.trim() : "",
			includeNote: false,
			rationale: typeof item.rationale == "string" ? item.rationale.trim() : typeof item.reason == "string" ? item.reason.trim() : "",
			status: "pending",
		});
	}

	if (suggestions.length == 0) throw new Error("LLM response contained no valid child node suggestions.");

	const warnings = adjustedCount > 0
		? [`Normalized ${adjustedCount} suggestion(s) to match valid child types for this node.`]
		: [];
	return {assistantSummary, suggestions, warnings};
}
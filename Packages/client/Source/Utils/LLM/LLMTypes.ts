import {ChildGroup, NodeType, Polarity} from "dm_common";

export enum LLMProviderMode {
	direct = "direct",
	server = "server",
}

export enum LLMDirectProviderPreset {
	openrouter = "openrouter",
	openai = "openai",
	custom = "custom",
}

export const LLM_DIRECT_PRESETS: Record<LLMDirectProviderPreset, {
	label: string,
	baseURL: string,
	defaultModel: string,
	modelPlaceholder: string,
	quickModels: {id: string, label: string}[],
}> = {
	[LLMDirectProviderPreset.openrouter]: {
		label: "OpenRouter",
		baseURL: "https://openrouter.ai/api/v1",
		defaultModel: "deepseek/deepseek-v4-flash",
		modelPlaceholder: "e.g. deepseek/deepseek-v4-flash, openai/gpt-4o-mini",
		quickModels: [
			{id: "deepseek/deepseek-v4-flash", label: "DeepSeek V4 Flash"},
			{id: "openai/gpt-oss-120b", label: "GPT-OSS 120B"},
			{id: "qwen/qwen4-35b-a3b", label: "Qwen 4 35B"},
			{id: "openai/gpt-4o-mini", label: "GPT-4o mini"},
			{id: "google/gemini-2.5-flash-lite", label: "Gemini 2.5 Flash Lite"},
		],
	},
	[LLMDirectProviderPreset.openai]: {
		label: "OpenAI",
		baseURL: "https://api.openai.com/v1",
		defaultModel: "gpt-4o-mini",
		modelPlaceholder: "e.g. gpt-4o-mini, gpt-4.1-mini",
		quickModels: [
			{id: "gpt-4o-mini", label: "gpt-4o-mini"},
			{id: "gpt-4.1-mini", label: "gpt-4.1-mini"},
		],
	},
	[LLMDirectProviderPreset.custom]: {
		label: "Custom (OpenAI-compatible)",
		baseURL: "http://localhost:11434/v1",
		defaultModel: "llama3.2",
		modelPlaceholder: "Model ID supported by your endpoint",
		quickModels: [],
	},
};

export type LLMChatMessage = {
	role: "system" | "user" | "assistant",
	content: string,
};

/** Discriminated action so future phases can extend to "edit_node" | "delete_node" | "reorganize". */
export type LLMSuggestionAction = "add_child";

export type LLMValidChildOption = {
	key: string,
	childType: NodeType,
	childGroup: ChildGroup,
	polarity: Polarity | null,
	displayName: string,
};

export type LLMChildSuggestion = {
	id: string,
	action: LLMSuggestionAction,
	childType: NodeType,
	childGroup: ChildGroup,
	polarity: Polarity | null,
	title: string,
	note: string,
	includeNote: boolean,
	rationale: string,
	status: "pending" | "adding" | "added" | "dismissed",
	addedNodePath?: string,
	error?: string,
};

export type LLMGenerationSet = {
	id: string,
	index: number,
	userPrompt: string,
	model: string,
	assistantSummary: string,
	suggestions: LLMChildSuggestion[],
	warnings: string[],
	rawResponse: string,
	totalTokens?: number,
};

export type LLMSession = {
	messages: LLMChatMessage[],
	sets: LLMGenerationSet[],
	activeSetIndex: number,
	isGenerating: boolean,
	error: string | null,
};

export type LLMTreeNodeSummary = {
	id: string,
	type: NodeType,
	group: ChildGroup | null,
	polarity: Polarity | null,
	title: string,
	note: string | null,
};

export type LLMTreeContextData = {
	mapName: string,
	targetNode: LLMTreeNodeSummary,
	ancestors: LLMTreeNodeSummary[],
	existingChildren: LLMTreeNodeSummary[],
	existingChildrenTotalCount: number,
	validChildOptions: LLMValidChildOption[],
	canUserAddChildren: boolean,
	addChildBlockedReason: string | null,
};

export type LLMPromptPreset = {
	id: string,
	label: string,
	shortDescription: string,
	prompt: string,
};

export type LLMGenerateRequest = {
	messages: LLMChatMessage[],
	model: string,
	signal?: AbortSignal,
};

export type LLMRecommendedModel = {
	id: string,
	label: string,
	creditCost: number,
};

export type LLMServerStatus = {
	configured: boolean,
	signedIn: boolean,
	defaultModel: string,
	selectedModel: string,
	selectedModelCreditCost: number | null,
	selectedModelError: string | null,
	weeklyCredits: number,
	creditsUsed: number,
	creditsRemaining: number,
	resetsAtMs: number,
	recommendedModels: LLMRecommendedModel[],
};

export type LLMGenerateResponse = {
	content: string,
	model: string,
	totalTokens?: number,
	serverQuota?: {
		creditCost: number,
		creditsUsed: number,
		creditsRemaining: number,
		weeklyCredits: number,
		resetsAtMs: number,
	},
};

export interface LLMProvider {
	readonly mode: LLMProviderMode;
	generate(req: LLMGenerateRequest): Promise<LLMGenerateResponse>;
}

const CHINESE_MODEL_RE = /(?:^|\/)(?:deepseek|qwen|z-ai|zhipu|glm-|moonshotai|kimi|minimax|baichuan|01-ai|yi-|stepfun|bytedance|doubao|baidu|ernie|tencent|hunyuan)/i;
const CHINA_SENSITIVE_TOPIC_RE = /\b(?:taiwan|taiwanese|taipei|tiananmen|tibet|tibetan|dalai lama|xinjiang|uyghur|uighur|hong kong|falun gong|xi jinping|ccp|chinese communist party|prc|china|chinese government|beijing|south china sea|cultural revolution|great leap forward)\b/i;

export function IsChineseLLMModel(modelID: string): boolean {
	return CHINESE_MODEL_RE.test(modelID.trim());
}

export function HasChinaSensitiveContext(ctx: LLMTreeContextData | null): boolean {
	if (!ctx) return false;
	const texts = [ctx.targetNode.title, ctx.targetNode.note ?? "", ...ctx.ancestors.map(a=>a.title)];
	return texts.some(t=>CHINA_SENSITIVE_TOPIC_RE.test(t));
}
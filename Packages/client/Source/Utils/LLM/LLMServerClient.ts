import {gql} from "@apollo/client";
import {apolloClient} from "Utils/LibIntegrations/Apollo.js";
import {LLMGenerateRequest, LLMGenerateResponse, LLMProvider, LLMProviderMode, LLMServerStatus} from "./LLMTypes.js";

type GenerateLLMSuggestionsData = {
	generateLlmSuggestions: {
		content: string,
		model: string,
		totalTokens: number | null,
		creditCost: number,
		creditsUsed: number,
		creditsRemaining: number,
		weeklyCredits: number,
		resetsAtMs: number,
	},
};

const LLM_SERVER_STATUS_QUERY = gql`
	query LLMServerStatus($model: String) {
		llmServerStatus(model: $model) {
			configured
			signedIn
			defaultModel
			selectedModel
			selectedModelCreditCost
			selectedModelError
			weeklyCredits
			creditsUsed
			creditsRemaining
			resetsAtMs
			recommendedModels {
				id
				label
				creditCost
			}
		}
	}
`;

const GENERATE_LLM_MUTATION = gql`
	mutation GenerateLLMSuggestions($input: GenerateLLMInput!) {
		generateLlmSuggestions(input: $input) {
			content
			model
			totalTokens
			creditCost
			creditsUsed
			creditsRemaining
			weeklyCredits
			resetsAtMs
		}
	}
`;

export async function FetchLLMServerStatus(model?: string): Promise<LLMServerStatus> {
	const trimmed = model?.trim() || undefined;
	const result = await apolloClient.query<{llmServerStatus: LLMServerStatus}>({
		query: LLM_SERVER_STATUS_QUERY,
		variables: {model: trimmed},
		fetchPolicy: "network-only",
	});
	if (!result.data?.llmServerStatus) {
		throw new Error("Could not load server LLM status.");
	}
	return result.data.llmServerStatus;
}

export class ServerLLMProvider implements LLMProvider {
	readonly mode = LLMProviderMode.server;

	async generate(req: LLMGenerateRequest): Promise<LLMGenerateResponse> {
		const trimmedModel = req.model?.trim() || undefined;
		let data: GenerateLLMSuggestionsData["generateLlmSuggestions"] | undefined;
		try {
			const result = await apolloClient.mutate<GenerateLLMSuggestionsData>({
				mutation: GENERATE_LLM_MUTATION,
				variables: {input: {messages: req.messages, model: trimmedModel}},
				context: req.signal ? {fetchOptions: {signal: req.signal}} : undefined,
			});
			data = result.data?.generateLlmSuggestions;
		} catch (ex: any) {
			if (ex?.name == "AbortError" || req.signal?.aborted) {
				throw new Error("Generation canceled.");
			}
			const gqlMsg = ex?.graphQLErrors?.[0]?.message ?? ex?.errors?.[0]?.message ?? ex?.message;
			throw new Error(gqlMsg || "Server LLM request failed.");
		}

		if (!data?.content) {
			throw new Error("Server LLM returned an empty response.");
		}
		return {
			content: data.content,
			model: data.model,
			totalTokens: data.totalTokens ?? undefined,
			serverQuota: {
				creditCost: data.creditCost,
				creditsUsed: data.creditsUsed,
				creditsRemaining: data.creditsRemaining,
				weeklyCredits: data.weeklyCredits,
				resetsAtMs: data.resetsAtMs,
			},
		};
	}
}
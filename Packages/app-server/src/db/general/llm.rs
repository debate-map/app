use std::collections::HashMap;
use std::env;
use std::time::{Duration, Instant};

use graphlink_rust::{AccessorContext, DataAnchorFor1, GQLError, ToOwnedV};
use rust_shared::anyhow::{Error, anyhow};
use rust_shared::async_graphql::{self, InputObject, Object, SimpleObject};
use rust_shared::chrono::{Datelike, TimeZone, Utc};
use rust_shared::once_cell::sync::Lazy;
use rust_shared::reqwest;
use rust_shared::rust_macros::wrap_slow_macros;
use rust_shared::serde::{Deserialize, Serialize};
use rust_shared::serde_json::{self, json};
use rust_shared::tokio::sync::RwLock;
use rust_shared::tokio_postgres::IsolationLevel;
use rust_shared::utils::type_aliases::JSONValue;
use tracing::{info, warn};

use crate::db::_general::ensure_gql;
use crate::db::commands::_shared::jsonb_utils::jsonb_set;
use crate::db::general::sign_in_::jwt_utils::{get_user_jwt_data_from_gql_ctx, try_get_user_jwt_data_from_gql_ctx};
use crate::db::user_hiddens::{UserHidden_LLMUsage, get_user_hidden};
use crate::store::storage::get_app_state_from_gql_ctx;

const DEFAULT_SERVER_MODEL: &str = "deepseek/deepseek-v4-flash";
const DEFAULT_OPENROUTER_BASE_URL: &str = "https://openrouter.ai/api/v1";
const DEFAULT_WEEKLY_CREDITS: i32 = 100;
const DEFAULT_MAX_TOKENS: u32 = 4000;
const DEFAULT_MODEL_BLACKLIST: &str = "openrouter/auto*";
const MAX_MESSAGES: usize = 20;
const MAX_TOTAL_CHARS: usize = 40_000;
const MAX_MODEL_ID_LEN: usize = 120;
const WEEK_MS: i64 = 7 * 24 * 60 * 60 * 1000;

// Credit pricing calibration: 1 credit ~= $0.0005 estimated call cost (1500 prompt + 800 completion tokens).
// With 100 credits/week (~$0.05/user/week), cheap open-weight/flash models cost 1-2 cr/call while frontier models cost ~20-50 cr/call.
const CREDIT_USD_UNIT: f64 = 0.0005;
const EST_PROMPT_TOKENS: f64 = 1500.0;
const EST_COMPLETION_TOKENS: f64 = 800.0;
const FALLBACK_CUSTOM_MODEL_CREDITS: i32 = 10;
const CATALOG_TTL_OK: Duration = Duration::from_secs(6 * 3600);
const CATALOG_TTL_ERR: Duration = Duration::from_secs(60);

/// Curated whitelist of recommended (mostly low-cost) models auto-listed in the UI.
const RECOMMENDED_MODELS: &[(&str, &str, i32)] =
	&[("deepseek/deepseek-v4-flash", "DeepSeek V4 Flash", 1), ("openai/gpt-oss-120b", "GPT-OSS 120B", 1), ("google/gemini-2.5-flash-lite", "Gemini 2.5 Flash Lite", 1), ("anthropic/claude-haiku-5.5", "Claude Haiku 5.5", 2), ("openai/gpt-4o-mini", "GPT-4o mini", 2)];

static HTTP_CLIENT: Lazy<reqwest::Client> = Lazy::new(|| reqwest::Client::builder().timeout(Duration::from_secs(45)).build().expect("Failed to construct reqwest HTTP client"));

struct ModelCatalogCache {
	fetched_at: Instant,
	ok: bool,
	costs: HashMap<String, i32>,
}
static MODEL_CATALOG_CACHE: Lazy<RwLock<Option<ModelCatalogCache>>> = Lazy::new(|| RwLock::new(None));

// config helpers
// ==========

fn default_server_model() -> String {
	env::var("LLM_SERVER_MODEL").ok().map(|s| s.trim().o()).filter(|s| !s.is_empty()).unwrap_or_else(|| DEFAULT_SERVER_MODEL.o())
}
fn openrouter_api_key() -> Option<String> {
	env::var("OPENROUTER_API_KEY").ok().map(|s| s.trim().o()).filter(|s| !s.is_empty())
}
fn openrouter_base_url() -> String {
	let base = env::var("OPENROUTER_BASE_URL").ok().map(|s| s.trim().trim_end_matches('/').o()).filter(|s| !s.is_empty()).unwrap_or_else(|| DEFAULT_OPENROUTER_BASE_URL.o());
	base.strip_suffix("/chat/completions").unwrap_or(&base).o()
}
fn openrouter_chat_url() -> String {
	format!("{}/chat/completions", openrouter_base_url())
}
fn openrouter_models_url() -> String {
	format!("{}/models", openrouter_base_url())
}

fn weekly_credits() -> i32 {
	for var_name in ["LLM_WEEKLY_CREDITS", "LLM_WEEKLY_LIMIT"] {
		if let Some(v) = env::var(var_name).ok().and_then(|s| s.trim().parse::<i32>().ok()).filter(|&v| v > 0) {
			return v;
		}
	}
	DEFAULT_WEEKLY_CREDITS
}
fn max_tokens() -> u32 {
	env::var("LLM_MAX_TOKENS").ok().and_then(|s| s.trim().parse::<u32>().ok()).filter(|&v| (100..=16384).contains(&v)).unwrap_or(DEFAULT_MAX_TOKENS)
}

fn matches_blacklist(model_id: &str, raw_blacklist: &str) -> bool {
	let needle = model_id.trim().to_ascii_lowercase();
	raw_blacklist.split(',').map(|s| s.trim().to_ascii_lowercase()).filter(|s| !s.is_empty()).any(|pat| if let Some(prefix) = pat.strip_suffix('*') { needle.starts_with(prefix) } else { needle == pat })
}
fn is_model_blacklisted(model_id: &str) -> bool {
	// block variable-price router models by default unless LLM_SERVER_MODEL_BLACKLIST overrides it
	let raw = env::var("LLM_SERVER_MODEL_BLACKLIST").unwrap_or_else(|_| DEFAULT_MODEL_BLACKLIST.o());
	matches_blacklist(model_id, &raw)
}

// pricing catalog & model validation
// ==========

fn compute_credit_cost(prompt_price: f64, completion_price: f64) -> i32 {
	if !prompt_price.is_finite() || !completion_price.is_finite() || prompt_price < 0.0 || completion_price < 0.0 {
		return FALLBACK_CUSTOM_MODEL_CREDITS;
	}
	let est_usd = prompt_price * EST_PROMPT_TOKENS + completion_price * EST_COMPLETION_TOKENS;
	(est_usd / CREDIT_USD_UNIT).ceil().clamp(1.0, 100_000.0) as i32
}

async fn get_model_catalog() -> Option<HashMap<String, i32>> {
	{
		let guard = MODEL_CATALOG_CACHE.read().await;
		if let Some(cache) = guard.as_ref() {
			let ttl = if cache.ok { CATALOG_TTL_OK } else { CATALOG_TTL_ERR };
			if cache.fetched_at.elapsed() < ttl {
				return (!cache.costs.is_empty()).then(|| cache.costs.clone());
			}
		}
	}

	let url = openrouter_models_url();
	let fetched: Result<HashMap<String, i32>, Error> = async {
		let res = HTTP_CLIENT.get(&url).timeout(Duration::from_secs(6)).send().await?;
		if !res.status().is_success() {
			return Err(anyhow!("HTTP {}", res.status().as_u16()));
		}
		let body: JSONValue = res.json().await?;
		let arr = body.get("data").and_then(|v| v.as_array()).ok_or_else(|| anyhow!("missing data array"))?;
		let mut map = HashMap::with_capacity(arr.len());
		for item in arr {
			let Some(id) = item.get("id").and_then(|v| v.as_str()).map(|s| s.trim().to_ascii_lowercase()).filter(|s| !s.is_empty()) else {
				continue;
			};
			let prompt = item.pointer("/pricing/prompt").and_then(|v| v.as_str()).and_then(|s| s.parse::<f64>().ok()).unwrap_or(-1.0);
			let completion = item.pointer("/pricing/completion").and_then(|v| v.as_str()).and_then(|s| s.parse::<f64>().ok()).unwrap_or(-1.0);
			map.insert(id, compute_credit_cost(prompt, completion));
		}
		if map.is_empty() {
			return Err(anyhow!("empty model catalog"));
		}
		Ok(map)
	}
	.await;

	let mut guard = MODEL_CATALOG_CACHE.write().await;
	match fetched {
		Ok(costs) => {
			*guard = Some(ModelCatalogCache { fetched_at: Instant::now(), ok: true, costs: costs.clone() });
			Some(costs)
		},
		Err(err) => {
			warn!("Could not refresh OpenRouter model pricing catalog. @url:{} @err:{}", url, err);
			// keep last known good pricing while backing off retries for CATALOG_TTL_ERR
			let stale_costs = guard.as_ref().map(|c| c.costs.clone()).unwrap_or_default();
			let res = (!stale_costs.is_empty()).then(|| stale_costs.clone());
			*guard = Some(ModelCatalogCache { fetched_at: Instant::now(), ok: false, costs: stale_costs });
			res
		},
	}
}

fn resolve_model_quote(model_id: &str, catalog: Option<&HashMap<String, i32>>) -> Result<i32, String> {
	let trimmed = model_id.trim();
	if trimmed.is_empty() {
		return Err("Model ID cannot be empty.".o());
	}
	if trimmed.len() > MAX_MODEL_ID_LEN || !trimmed.bytes().all(|b| b.is_ascii_alphanumeric() || matches!(b, b'/' | b'-' | b'_' | b'.' | b':' | b'~')) {
		return Err("Invalid model ID format.".o());
	}
	if is_model_blacklisted(trimmed) {
		return Err(format!("Model \"{trimmed}\" is disabled on this server."));
	}

	let lower = trimmed.to_ascii_lowercase();
	if let Some(costs) = catalog
		&& let Some(&cost) = costs.get(&lower)
	{
		return Ok(cost);
	}
	if let Some(&(_, _, fallback_cost)) = RECOMMENDED_MODELS.iter().find(|(id, _, _)| id.eq_ignore_ascii_case(trimmed)) {
		return Ok(fallback_cost);
	}
	if catalog.is_some() {
		return Err(format!("Model \"{trimmed}\" was not found on OpenRouter."));
	}
	Ok(FALLBACK_CUSTOM_MODEL_CREDITS)
}

fn build_recommended_models(default_model: &str, catalog: Option<&HashMap<String, i32>>) -> Vec<LLMRecommendedModel> {
	let mut out = Vec::with_capacity(RECOMMENDED_MODELS.len() + 1);
	let mut seen = Vec::new();

	// Ensure the configured default server model is always listed first (unless blacklisted).
	if !is_model_blacklisted(default_model) {
		let matched = RECOMMENDED_MODELS.iter().find(|(id, _, _)| id.eq_ignore_ascii_case(default_model));
		let label = matched.map(|(_, l, _)| (*l).o()).unwrap_or_else(|| default_model.o());
		let cost = resolve_model_quote(default_model, catalog).unwrap_or(1);
		out.push(LLMRecommendedModel { id: default_model.o(), label, creditCost: cost });
		seen.push(default_model.to_ascii_lowercase());
	}

	for &(id, label, fallback_cost) in RECOMMENDED_MODELS {
		let lower = id.to_ascii_lowercase();
		if seen.contains(&lower) || is_model_blacklisted(id) {
			continue;
		}
		let cost = catalog.and_then(|c| c.get(&lower).copied()).unwrap_or(fallback_cost);
		out.push(LLMRecommendedModel { id: id.o(), label: label.o(), creditCost: cost });
		seen.push(lower);
	}
	out
}

// weekly credit accounting (stored in user_hiddens.extras->llmUsage, flattened at top-level of `data` blob via jsonb_set)
// ==========

/// Returns `(week_start_ms, resets_at_ms)` aligned to Monday 00:00:00 UTC.
fn current_week_bounds_ms() -> (i64, i64) {
	let now = Utc::now();
	let days_since_mon = i64::from(now.weekday().num_days_from_monday());
	let today_midnight = Utc.with_ymd_and_hms(now.year(), now.month(), now.day(), 0, 0, 0).single().unwrap();
	let week_start_ms = today_midnight.timestamp_millis() - days_since_mon * 86_400_000;
	(week_start_ms, week_start_ms + WEEK_MS)
}

/// Reads weekly credits used from either `UserHidden.extras` or a raw `user_hiddens.data` JSONB blob (where extras keys sit at root).
fn read_credits_used_for_week(blob: &JSONValue, week_start_ms: i64) -> i32 {
	blob.get("llmUsage").and_then(|v| serde_json::from_value::<UserHidden_LLMUsage>(v.clone()).ok()).filter(|u| u.weekStartMs == week_start_ms).map(|u| u.creditsUsed.unwrap_or(u.callsUsed).max(0)).unwrap_or(0)
}

async fn reserve_weekly_credits(gql_ctx: &async_graphql::Context<'_>, user_id: &str, week_start_ms: i64, resets_at_ms: i64, limit: i32, cost: i32) -> Result<i32, Error> {
	// read committed lets concurrent calls wait on the row lock instead of failing with 40001
	let mut client = get_app_state_from_gql_ctx(gql_ctx).db_pool.get().await?;
	let tx = client.build_transaction().isolation_level(IsolationLevel::ReadCommitted).start().await?;
	let row = tx.query_opt(r#"SELECT data FROM "user_hiddens" WHERE id = $1 FOR UPDATE"#, &[&user_id]).await?.ok_or_else(|| anyhow!("User profile record not found."))?;
	let data: JSONValue = row.get("data");
	let used = read_credits_used_for_week(&data, week_start_ms);
	let remaining = (limit - used).max(0);
	if used + cost > limit {
		let reset_str = Utc.timestamp_millis_opt(resets_at_ms).single().map(|dt| dt.format("%a %b %e (UTC)").to_string()).unwrap_or_else(|| "next week".o());
		return Err(anyhow!("Not enough weekly server LLM credits (this model costs {cost} cr/call; you have {remaining}/{limit} cr left). Pick a cheaper model, wait until {reset_str}, or switch to Direct (BYOK)."));
	}
	let next_used = used + cost;
	let usage_json = json!({"weekStartMs": week_start_ms, "creditsUsed": next_used});
	jsonb_set(&tx, "user_hiddens", user_id, "extras", vec!["llmUsage".o()], Some(usage_json)).await?;
	tx.commit().await?;
	Ok(next_used)
}

async fn refund_weekly_credits(gql_ctx: &async_graphql::Context<'_>, user_id: &str, week_start_ms: i64, cost: i32) {
	let res: Result<(), Error> = async {
		let mut client = get_app_state_from_gql_ctx(gql_ctx).db_pool.get().await?;
		let tx = client.build_transaction().isolation_level(IsolationLevel::ReadCommitted).start().await?;
		if let Some(row) = tx.query_opt(r#"SELECT data FROM "user_hiddens" WHERE id = $1 FOR UPDATE"#, &[&user_id]).await? {
			let data: JSONValue = row.get("data");
			let used = read_credits_used_for_week(&data, week_start_ms);
			let next_used = (used - cost).max(0);
			if next_used != used {
				let usage_json = json!({"weekStartMs": week_start_ms, "creditsUsed": next_used});
				jsonb_set(&tx, "user_hiddens", user_id, "extras", vec!["llmUsage".o()], Some(usage_json)).await?;
			}
		}
		tx.commit().await?;
		Ok(())
	}
	.await;
	if let Err(err) = res {
		warn!("Failed to refund weekly LLM credits. @userID:{} @cost:{} @err:{}", user_id, cost, err);
	}
}

// OpenRouter HTTP client
// ==========

fn extract_choice_content(data: &JSONValue) -> String {
	let Some(content) = data.pointer("/choices/0/message/content") else { return String::new() };
	if let Some(s) = content.as_str() {
		return s.o();
	}
	if let Some(arr) = content.as_array() {
		return arr.iter().filter_map(|p| p.as_str().or_else(|| p.get("text").and_then(|t| t.as_str()))).collect::<Vec<_>>().join("\n");
	}
	String::new()
}

fn extract_upstream_error(status: u16, body: &str) -> String {
	if let Ok(parsed) = serde_json::from_str::<JSONValue>(body) {
		for ptr in ["/error/message", "/message", "/detail"] {
			if let Some(msg) = parsed.pointer(ptr).and_then(|v| v.as_str()).map(str::trim).filter(|s| !s.is_empty()) {
				return format!("LLM provider error (HTTP {status}): {msg}");
			}
		}
	}
	match status {
		401 | 403 => format!("Server LLM provider rejected API credentials (HTTP {status})."),
		402 => "Server LLM provider account has insufficient credits (HTTP 402).".o(),
		429 => "Server LLM provider rate limit reached (HTTP 429). Please retry shortly or use Direct (BYOK).".o(),
		_ => format!("LLM provider error (HTTP {status})."),
	}
}

async fn call_openrouter(api_key: &str, model: &str, messages: &[LLMChatMessageInput]) -> Result<(String, String, Option<i32>), Error> {
	let url = openrouter_chat_url();
	let max_tok = max_tokens();
	let send_once = |use_json_mode: bool, use_temp: bool| {
		let mut body = json!({
			"model": model,
			"messages": messages,
			"max_tokens": max_tok,
		});
		if use_temp {
			body["temperature"] = json!(0.7);
		}
		if use_json_mode {
			body["response_format"] = json!({"type": "json_object"});
		}
		let url = url.clone();
		async move {
			let res = HTTP_CLIENT.post(&url).header("Authorization", format!("Bearer {api_key}")).header("HTTP-Referer", "https://debatemap.app").header("X-Title", "Debate Map").json(&body).send().await.map_err(|e| anyhow!("Failed to reach server LLM provider: {e}"))?;
			let status = res.status().as_u16();
			let text = res.text().await.unwrap_or_default();
			Ok::<(u16, String), Error>((status, text))
		}
	};

	let (mut use_json_mode, mut use_temp) = (true, true);
	let (mut status, mut text) = send_once(use_json_mode, use_temp).await?;
	for _ in 0..2 {
		if status != 400 {
			break;
		}
		let lower = text.to_lowercase();
		let retry_no_json = use_json_mode && (lower.contains("response_format") || lower.contains("json_object"));
		let retry_no_temp = use_temp && lower.contains("temperature");
		if !retry_no_json && !retry_no_temp {
			break;
		}
		if retry_no_json {
			use_json_mode = false;
		}
		if retry_no_temp {
			use_temp = false;
		}
		(status, text) = send_once(use_json_mode, use_temp).await?;
	}
	if !(200..300).contains(&status) {
		return Err(anyhow!("{}", extract_upstream_error(status, &text)));
	}

	let data: JSONValue = serde_json::from_str(&text).map_err(|e| anyhow!("Invalid JSON returned by LLM provider: {e}"))?;
	let content = extract_choice_content(&data);
	if content.trim().is_empty() {
		return Err(anyhow!("LLM provider returned empty message content."));
	}
	let actual_model = data.get("model").and_then(|v| v.as_str()).filter(|s| !s.is_empty()).unwrap_or(model).o();
	let total_tokens = data.pointer("/usage/total_tokens").and_then(|v| v.as_i64()).map(|n| n as i32);
	Ok((content, actual_model, total_tokens))
}

wrap_slow_macros! {

// queries
// ==========

#[derive(SimpleObject, Clone, Serialize, Deserialize)]
pub struct LLMRecommendedModel {
	pub id: String,
	pub label: String,
	pub creditCost: i32,
}

#[derive(SimpleObject, Clone, Serialize, Deserialize)]
pub struct LLMServerStatus {
	pub configured: bool,
	pub signedIn: bool,
	pub defaultModel: String,
	pub selectedModel: String,
	pub selectedModelCreditCost: Option<i32>,
	pub selectedModelError: Option<String>,
	pub weeklyCredits: i32,
	pub creditsUsed: i32,
	pub creditsRemaining: i32,
	pub resetsAtMs: f64,
	pub recommendedModels: Vec<LLMRecommendedModel>,
}

#[derive(Default)] pub struct QueryShard_General_LLM;
#[Object] impl QueryShard_General_LLM {
	async fn llmServerStatus(&self, gql_ctx: &async_graphql::Context<'_>, model: Option<String>) -> Result<LLMServerStatus, GQLError> {
		let configured = openrouter_api_key().is_some();
		let default_model = default_server_model();
		let selected_model = model.as_deref().map(str::trim).filter(|s| !s.is_empty()).unwrap_or(&default_model).o();
		let limit = weekly_credits();
		let (week_start_ms, resets_at_ms) = current_week_bounds_ms();

		let catalog = get_model_catalog().await;
		let recommended_models = build_recommended_models(&default_model, catalog.as_ref());
		let (selected_cost, selected_error) = match resolve_model_quote(&selected_model, catalog.as_ref()) {
			Ok(cost) => (Some(cost), None),
			Err(err) => (None, Some(err)),
		};

		let jwt_opt = try_get_user_jwt_data_from_gql_ctx(gql_ctx).await?;
		let (signed_in, credits_used) = if let Some(jwt) = jwt_opt {
			let mut anchor = DataAnchorFor1::empty(); // holds pg-client
			let ctx = AccessorContext::new_read(&mut anchor, gql_ctx, true).await?;
			let used = get_user_hidden(&ctx, &jwt.id).await.ok().map(|uh| read_credits_used_for_week(&uh.extras, week_start_ms)).unwrap_or(0);
			(true, used)
		} else {
			(false, 0)
		};

		Ok(LLMServerStatus {
			configured,
			signedIn: signed_in,
			defaultModel: default_model,
			selectedModel: selected_model,
			selectedModelCreditCost: selected_cost,
			selectedModelError: selected_error,
			weeklyCredits: limit,
			creditsUsed: credits_used,
			creditsRemaining: (limit - credits_used).max(0),
			resetsAtMs: resets_at_ms as f64,
			recommendedModels: recommended_models,
		})
	}
}

// mutations
// ==========

#[derive(InputObject, Clone, Serialize, Deserialize)]
pub struct LLMChatMessageInput {
	pub role: String,
	pub content: String,
}

#[derive(InputObject, Serialize, Deserialize)]
pub struct GenerateLLMInput {
	pub messages: Vec<LLMChatMessageInput>,
	pub model: Option<String>,
}

#[derive(SimpleObject, Clone, Serialize, Deserialize)]
pub struct GenerateLLMResult {
	pub content: String,
	pub model: String,
	pub totalTokens: Option<i32>,
	pub creditCost: i32,
	pub creditsUsed: i32,
	pub creditsRemaining: i32,
	pub weeklyCredits: i32,
	pub resetsAtMs: f64,
}

#[derive(Default)] pub struct MutationShard_General_LLM;
#[Object] impl MutationShard_General_LLM {
	async fn generateLlmSuggestions(&self, gql_ctx: &async_graphql::Context<'_>, input: GenerateLLMInput) -> Result<GenerateLLMResult, GQLError> {
		let jwt = get_user_jwt_data_from_gql_ctx(gql_ctx)
			.await
			.map_err(|_| anyhow!("Sign in to use Debate Map's weekly server LLM credits, or switch to Direct (BYOK) in Settings."))?;
		ensure_gql(!jwt.readOnly.unwrap_or(false), "Read-only sessions cannot use server LLM credits.")?;
		let api_key = openrouter_api_key()
			.ok_or_else(|| anyhow!("Server LLM mode is not configured on this server (OPENROUTER_API_KEY is unset). Switch to Direct (BYOK) in Settings."))?;

		ensure_gql(!input.messages.is_empty() && input.messages.len() <= MAX_MESSAGES, "Request must include between 1 and 20 messages.")?;
		let mut total_chars = 0usize;
		for msg in &input.messages {
			ensure_gql(matches!(msg.role.as_str(), "system" | "user" | "assistant"), "Invalid chat message role.")?;
			total_chars += msg.content.len();
		}
		ensure_gql(total_chars <= MAX_TOTAL_CHARS, "Prompt context exceeds maximum allowed size.")?;

		let default_model = default_server_model();
		let requested_model = input.model.as_deref().map(str::trim).filter(|s| !s.is_empty()).unwrap_or(&default_model).o();

		let catalog = get_model_catalog().await;
		let credit_cost = resolve_model_quote(&requested_model, catalog.as_ref()).map_err(|e| anyhow!("{e}"))?;

		let limit = weekly_credits();
		let (week_start_ms, resets_at_ms) = current_week_bounds_ms();

		// Reserve credits in a short DB tx BEFORE calling OpenRouter so no DB connection is held across HTTP I/O.
		let credits_used = reserve_weekly_credits(gql_ctx, &jwt.id, week_start_ms, resets_at_ms, limit, credit_cost).await?;

		let (content, actual_model, total_tokens) = match call_openrouter(&api_key, &requested_model, &input.messages).await {
			Ok(ok) => ok,
			Err(err) => {
				refund_weekly_credits(gql_ctx, &jwt.id, week_start_ms, credit_cost).await;
				return Err(err.into());
			},
		};

		info!("LLM suggestions generated. @userID:{} @model:{} @creditCost:{} @creditsUsed:{}/{}", jwt.id, actual_model, credit_cost, credits_used, limit);

		Ok(GenerateLLMResult {
			content,
			model: actual_model,
			totalTokens: total_tokens,
			creditCost: credit_cost,
			creditsUsed: credits_used,
			creditsRemaining: (limit - credits_used).max(0),
			weeklyCredits: limit,
			resetsAtMs: resets_at_ms as f64,
		})
	}
}

}

#[cfg(test)]
mod tests {
	use super::*;

	#[test]
	fn credit_cost_scales_with_model_price() {
		assert_eq!(compute_credit_cost(0.00000009, 0.00000018), 1); // DeepSeek V4 Flash
		assert_eq!(compute_credit_cost(0.00000015, 0.0000006), 2); // GPT-4o mini
		assert_eq!(compute_credit_cost(0.000002, 0.00001), 22); // Claude Sonnet 5.5
		assert_eq!(compute_credit_cost(0.000004, 0.00002), 44); // Claude Opus 5.5
		assert_eq!(compute_credit_cost(-1.0, -1.0), FALLBACK_CUSTOM_MODEL_CREDITS);
	}

	#[test]
	fn reads_legacy_calls_used_and_new_credits_used() {
		let week = 1_700_000_000_000i64;
		let legacy = json!({"llmUsage": {"weekStartMs": week, "callsUsed": 7}});
		assert_eq!(read_credits_used_for_week(&legacy, week), 7);
		let current = json!({"llmUsage": {"weekStartMs": week, "creditsUsed": 25}});
		assert_eq!(read_credits_used_for_week(&current, week), 25);
		assert_eq!(read_credits_used_for_week(&current, week + WEEK_MS), 0);
	}

	#[test]
	fn resolve_model_quote_checks_catalog_and_blacklist() {
		let mut catalog = HashMap::new();
		catalog.insert("deepseek/deepseek-v4-flash".o(), 1);
		catalog.insert("anthropic/claude-opus-5.5".o(), 44);

		assert_eq!(resolve_model_quote("deepseek/deepseek-v4-flash", Some(&catalog)).unwrap(), 1);
		assert_eq!(resolve_model_quote("anthropic/claude-opus-5.5", Some(&catalog)).unwrap(), 44);
		assert!(resolve_model_quote("unknown/does-not-exist", Some(&catalog)).is_err());
		assert!(resolve_model_quote("bad model id", Some(&catalog)).is_err());

		let bl = "anthropic/claude-opus-5.5,blocked-lab/*";
		assert!(matches_blacklist("anthropic/claude-opus-5.5", bl));
		assert!(matches_blacklist("blocked-lab/any-model", bl));
		assert!(!matches_blacklist("deepseek/deepseek-v4-flash", bl));
	}
}

use graphlink_rust::{AccessorContext, DBPool, DataAnchorFor1, QueryFilter, ToOwnedV, get_db_entry_base, new_uuid_v4_as_b64, time_since_epoch_ms_i64};
use rust_shared::{
	anyhow::{Error, anyhow},
	async_graphql::ID,
	serde_json::json,
	tokio_postgres::IsolationLevel,
	utils::type_aliases::JSONValue,
};
use tracing::error;

use crate::db::{
	command_runs::CommandRun,
	commands::{
		_command::upsert_db_entry_by_id_for_struct,
		add_notification::{self, AddNotificationInput, add_notification},
	},
	maps::{Map, get_map},
	subscriptions::Subscription,
	user_hiddens::get_user_hidden,
	users::User,
};

pub async fn record_command_run_if_root(ctx: &AccessorContext<'_>, actor: &User, is_root: bool, command_name: String, command_input: JSONValue, command_result: JSONValue, involved_nodes: Vec<String>) -> Result<(), Error> {
	if !is_root {
		return Ok(());
	}
	record_command_run(ctx, actor, command_name, command_input, command_result, involved_nodes).await
}

pub async fn record_command_run(ctx: &AccessorContext<'_>, actor: &User, command_name: String, command_input: JSONValue, command_result: JSONValue, involved_nodes: Vec<String>) -> Result<(), Error> {
	let actor_hidden = get_user_hidden(ctx, actor.id.as_str()).await?;
	let make_public_base = actor_hidden.addToStream;

	// Trim old command-runs post-commit at READ COMMITTED so we don't acquire a table-wide SIReadLock
	// on "commandRuns" inside every SERIALIZABLE command transaction (which causes rw-dependency 40001s between unrelated commands).
	if ctx.supports_post_commit_tasks() && !ctx.only_validate {
		ctx.add_post_commit_task(|db_pool: DBPool| async move { trim_old_command_runs_on_pool(&db_pool).await });
	} else if !ctx.only_validate {
		ctx.with_rls_disabled(|| async { trim_old_command_runs_in_tx(ctx).await }, Some("Failed to perform trimming of old command-runs.")).await?;
	}

	let id = new_uuid_v4_as_b64();

	let command_run = CommandRun {
		// set by this func
		id: ID(id.clone()),
		actor: actor.id.to_string(),
		runTime: time_since_epoch_ms_i64(),
		public_base: make_public_base,
		// pass-through
		commandName: command_name.clone(),
		commandInput: command_input,
		commandResult: command_result,
		c_involvedNodes: involved_nodes.clone(),
		c_accessPolicyTargets: vec![], // auto-set by db
	};

	upsert_db_entry_by_id_for_struct(&ctx, "commandRuns".to_owned(), command_run.id.to_string(), command_run).await?;

	// other users' subscriptions and notifications: their policy (admin or own rows) hides them from the actor
	ctx.with_rls_disabled(
		|| async {
			for node in involved_nodes {
				// Use `get_db_entry_base` so Postgres errors (eg. 40001) propagate instead of leaving the transaction aborted.
				let subscription = get_db_entry_base::<Subscription>(
					&ctx,
					"subscriptions",
					&Some(json!({
						"node": {"equalTo": node},
						"user": {"notEqualTo": actor.id.to_string()}
					})),
				)
				.await?;

				if let Some(subscription) = subscription {
					if (subscription.addChildNode && command_name == "addChildNode")
						|| (subscription.addNodeLink && command_name == "addNodeLink")
						|| (subscription.addNodeRevision && command_name == "addNodeRevision")
						|| (subscription.deleteNode && command_name == "deleteNode")
						|| (subscription.deleteNodeLink && command_name == "deleteNodeLink")
						|| (subscription.setNodeRating && command_name == "setNodeRating")
					{
						add_notification(ctx, actor, false, AddNotificationInput { user: subscription.user, commandRun: id.to_string(), readTime: None }, false).await?;
					}
				};
			}

			Ok(())
		},
		Some("Failed to notify the subscribers of a command-run."),
	)
	.await?;

	Ok(())
}

const TRIM_COMMAND_RUNS_ADVISORY_LOCK_KEY: i64 = 734_092_817_410_293_847;

const TRIM_OLD_COMMAND_RUNS_SQL: &str = r#"
	DELETE FROM "commandRuns"
	WHERE id IN (
		SELECT id FROM (
			SELECT id, "runTime", ROW_NUMBER() OVER (ORDER BY "runTime" DESC, id DESC) AS rn
			FROM "commandRuns"
		) sub
		WHERE rn > 100 AND (rn > 1000 OR "runTime" < $1::bigint)
		ORDER BY "runTime" ASC, id ASC
		LIMIT 10
	)
"#;

/// Keeps the most recent 100 command-runs always, plus entries from the last 3 days up to 1000 total, deleting at most 10 oldest per run.
async fn trim_old_command_runs_on_pool(db_pool: &DBPool) -> Result<(), Error> {
	let mut client = db_pool.get().await?;
	let tx = client.build_transaction().isolation_level(IsolationLevel::ReadCommitted).start().await?;
	// Non-blocking advisory lock so concurrent bursts skip redundant window-sorts and avoid delete deadlocks.
	let acquired: bool = tx.query_one("SELECT pg_try_advisory_xact_lock($1)", &[&TRIM_COMMAND_RUNS_ADVISORY_LOCK_KEY]).await?.get(0);
	if !acquired {
		return Ok(());
	}
	let cutoff_ms = time_since_epoch_ms_i64() - 3 * 24 * 60 * 60 * 1000;
	tx.execute(TRIM_OLD_COMMAND_RUNS_SQL, &[&cutoff_ms]).await?;
	tx.commit().await?;
	Ok(())
}

async fn trim_old_command_runs_in_tx(ctx: &AccessorContext<'_>) -> Result<(), Error> {
	let cutoff_ms = time_since_epoch_ms_i64() - 3 * 24 * 60 * 60 * 1000;
	ctx.tx.execute(TRIM_OLD_COMMAND_RUNS_SQL, &[&cutoff_ms]).await?;
	Ok(())
}

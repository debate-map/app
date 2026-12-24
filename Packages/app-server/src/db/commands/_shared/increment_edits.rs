use graphlink_rust::{AccessorContext, DBPool, time_since_epoch_ms_i64};
use rust_shared::{anyhow::Error, tokio_postgres::IsolationLevel};

use crate::db::users::User;

const INCREMENT_USER_EDITS_SQL: &str = r#"
	UPDATE "users"
	SET data = jsonb_set(
		jsonb_set(data, '{edits}', to_jsonb(COALESCE((data->>'edits')::integer, 0) + 1), true),
		'{lastEditAt}', to_jsonb(GREATEST(COALESCE((data->>'lastEditAt')::bigint, 0), $2::bigint)), true
	)
	WHERE id = $1
"#;

const INCREMENT_MAP_EDITS_SQL: &str = r#"
	UPDATE "maps"
	SET data = jsonb_set(
		jsonb_set(data, '{edits}', to_jsonb(COALESCE((data->>'edits')::integer, 0) + 1), true),
		'{editedAt}', to_jsonb(GREATEST(COALESCE((data->>'editedAt')::bigint, 0), $2::bigint)), true
	)
	WHERE id = $1
"#;

pub async fn increment_edits_if_valid(ctx: &AccessorContext<'_>, user: Option<&User>, map_id: Option<String>, is_root: bool, caller_wants_increment: Option<bool>) -> Result<(), Error> {
	if !is_root || !caller_wants_increment.unwrap_or(true) || ctx.only_validate {
		return Ok(());
	}

	let user_id = user.map(|u| u.id.to_string());
	if user_id.is_none() && map_id.is_none() {
		return Ok(());
	}

	// Run edit-count increments post-commit at READ COMMITTED so concurrent commands on the same user
	// or map never conflict on `users` / `maps` rows inside the SERIALIZABLE transaction (and atomic
	// jsonb_set never overwrites concurrent edits to other fields like displayName or map name).
	if ctx.supports_post_commit_tasks() {
		if let Some(uid) = user_id.clone() {
			ctx.add_post_commit_task(move |db_pool: DBPool| async move {
				let mut client = db_pool.get().await?;
				let tx = client.build_transaction().isolation_level(IsolationLevel::ReadCommitted).start().await?;
				let now_ms = time_since_epoch_ms_i64();
				tx.execute(INCREMENT_USER_EDITS_SQL, &[&uid, &now_ms]).await?;
				tx.commit().await?;
				Ok(())
			});
		}
		if let Some(mid) = map_id {
			let actor_id_for_rls = user_id.unwrap_or_else(|| "<none>".to_owned());
			ctx.add_post_commit_task(move |db_pool: DBPool| async move {
				let mut client = db_pool.get().await?;
				// Enforce `"maps"` RLS via rls_obeyer so callers cannot mutate inaccessible private maps via an arbitrary mapID.
				let tx = client.build_transaction().isolation_level(IsolationLevel::ReadCommitted).start().await?;
				tx.execute("SELECT set_config('app.current_user_id', $1, true)", &[&actor_id_for_rls]).await?;
				tx.execute("SET LOCAL ROLE rls_obeyer", &[]).await?;
				let now_ms = time_since_epoch_ms_i64();
				tx.execute(INCREMENT_MAP_EDITS_SQL, &[&mid, &now_ms]).await?;
				tx.commit().await?;
				Ok(())
			});
		}
		return Ok(());
	}

	// Fallback when called outside a runner that drains post-commit tasks: still use atomic SQL under `ctx.tx` (which already enforces RLS).
	if let Some(uid) = user_id {
		increment_user_edits(ctx, &uid).await?;
	}
	if let Some(mid) = map_id {
		increment_map_edits(ctx, &mid).await?;
	}
	Ok(())
}

pub async fn increment_user_edits(ctx: &AccessorContext<'_>, user_id: &str) -> Result<(), Error> {
	let now_ms = time_since_epoch_ms_i64();
	ctx.tx.execute(INCREMENT_USER_EDITS_SQL, &[&user_id, &now_ms]).await?;
	Ok(())
}

pub async fn increment_map_edits(ctx: &AccessorContext<'_>, map_id: &str) -> Result<(), Error> {
	let now_ms = time_since_epoch_ms_i64();
	ctx.tx.execute(INCREMENT_MAP_EDITS_SQL, &[&map_id, &now_ms]).await?;
	Ok(())
}

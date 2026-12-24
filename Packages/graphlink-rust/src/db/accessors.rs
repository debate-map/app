use std::pin::Pin;
use std::sync::Mutex;
use std::sync::atomic::{AtomicBool, Ordering};

use crate::anyhow::{Error, anyhow, bail, ensure};
use crate::async_graphql;
use crate::serde::Serialize;
use crate::tokio_postgres::IsolationLevel;
use crate::tokio_postgres::{Row, types::ToSql};
use crate::tracing::{error, warn};
use crate::utils::auth::jwt_utils_base::UserJWTData;
use crate::utils::general::data_anchor::DataAnchorFor1;
use crate::utils::general::extensions::ToOwnedV;
use crate::utils::general::type_aliases::{DBPool, PGClientObject};
use deadpool_postgres::{Pool, Transaction};
use futures_util::{Future, TryStreamExt};
use serde::de::DeserializeOwned;

use crate::get_app_state_from_gql_ctx;
use crate::get_user;
use crate::{FilterInput, QueryFilter, SQLFragment, ToSqlWrapper, get_entries_in_collection_base};
use crate::{get_user_jwt_data_from_gql_ctx, try_get_user_jwt_data_from_gql_ctx};

use super::generic_handlers::queries::{self, get_db_entries_base, get_db_entry_base};
use super::transactions::{start_read_transaction, start_write_transaction};

/// Helper function to defer constraints in a database transaction.
/// This is generally used to avoid foreign-key constraint violations, when multiple rows (linked with each other through foreign-key constraints) are being updated within the same command/transaction.
pub async fn defer_constraints(tx: &Transaction<'_>) -> Result<(), Error> {
	tx.execute("SET CONSTRAINTS ALL DEFERRED", &[]).await?;
	Ok(())
}
pub async fn trigger_deferred_constraints(tx: &Transaction<'_>) -> Result<(), Error> {
	// this triggers previously-deferred constraints to be checked immediately (see: https://www.postgresql.org/docs/current/sql-set-constraints.html)
	tx.execute("SET CONSTRAINTS ALL IMMEDIATE", &[]).await?;
	Ok(())
}

pub type PostCommitTask = Box<dyn FnOnce(DBPool) -> Pin<Box<dyn Future<Output = Result<(), Error>> + Send>> + Send>;

pub async fn run_post_commit_tasks(tasks: Vec<PostCommitTask>, db_pool: &DBPool) {
	for task in tasks {
		if let Err(err) = task(db_pool.clone()).await {
			warn!("Post-commit task failed (main transaction already committed). @err:{:?}", err);
		}
	}
}

pub struct AccessorContext<'a> {
	pub gql_ctx: Option<&'a async_graphql::Context<'a>>,
	pub tx: Transaction<'a>,
	pub only_validate: bool,
	rls_enabled: AtomicBool,
	supports_post_commit_tasks: AtomicBool,
	post_commit_tasks: Mutex<Vec<PostCommitTask>>,
}
impl<'a> AccessorContext<'a> {
	// base constructor
	pub fn new_raw(gql_ctx: Option<&'a async_graphql::Context<'a>>, tx: Transaction<'a>, only_validate: bool, rls_enabled: bool) -> Self {
		Self {
			gql_ctx,
			tx,
			only_validate,
			rls_enabled: AtomicBool::new(rls_enabled),
			supports_post_commit_tasks: AtomicBool::new(false),
			post_commit_tasks: Mutex::new(Vec::new()),
		}
	}

	// low-level constructors
	pub async fn new_read_base(anchor: &'a mut DataAnchorFor1<PGClientObject>, gql_ctx: Option<&'a async_graphql::Context<'a>>, db_pool: &DBPool, user: Option<UserJWTData>, mut bypass_rls: bool, isolation_level: IsolationLevel) -> Result<AccessorContext<'a>, Error> {
		let tx = start_read_transaction(anchor, db_pool, isolation_level).await?;
		let user_id_or_placeholder = user.as_ref().map(|a| a.id.clone()).unwrap_or("<none>".o());
		tx.execute("SELECT set_config('app.current_user_id', $1, true)", &[&user_id_or_placeholder]).await?;
		/*let user_is_admin = TODO;
		tx.execute("SELECT set_config('app.current_user_admin', $1, true)", &[&user_is_admin]).await?;*/
		let new_self = Self {
			gql_ctx,
			tx,
			only_validate: false,
			rls_enabled: AtomicBool::new(false),
			supports_post_commit_tasks: AtomicBool::new(false),
			post_commit_tasks: Mutex::new(Vec::new()),
		}; // rls not enabled quite yet; we'll do that in a moment

		// if user is admin, set bypass_rls to true (an optimization, to remove the need for having the RLS rules involved at all)
		// todo: maybe change `bypass_rls` to an enum named `rls_apply`, with values "Bypass", "BypassIfAdmin", and "Apply"
		if let Some(user_id) = user.map(|a| a.id) {
			let user_admin = get_user(&new_self, &user_id).await?.permissionGroups.admin;
			if user_admin {
				bypass_rls = true;
				new_self.rls_enabled.store(true, Ordering::SeqCst);
			}
		}

		// if bypass_rls is false, then enforce rls-policies (for this transaction) by switching to the "rls_obeyer" role
		if !bypass_rls {
			new_self.enable_rls().await?;
		}

		Ok(new_self)
	}
	pub async fn new_write_base(anchor: &'a mut DataAnchorFor1<PGClientObject>, gql_ctx: Option<&'a async_graphql::Context<'a>>, db_pool: &DBPool, user: Option<UserJWTData>, bypass_rls: bool) -> Result<AccessorContext<'a>, Error> {
		Self::new_write_advanced_base(anchor, gql_ctx, db_pool, user, bypass_rls, Some(false)).await
	}
	pub async fn new_write_advanced_base(anchor: &'a mut DataAnchorFor1<PGClientObject>, gql_ctx: Option<&'a async_graphql::Context<'a>>, db_pool: &DBPool, user: Option<UserJWTData>, bypass_rls: bool, only_validate: Option<bool>) -> Result<AccessorContext<'a>, Error> {
		if !bypass_rls {
			match &user {
				None => bail!("Cannot create write transaction without a user JWT (ie. auth-data) supplied."),
				Some(jwt_data) => {
					let jwt_read_only = jwt_data.readOnly.unwrap_or(false);
					ensure!(!jwt_read_only, "Cannot create write transaction using a read-only JWT.");
				},
			}
		}

		let tx = start_write_transaction(anchor, db_pool).await?;
		tx.execute("SELECT set_config('app.current_user_id', $1, true)", &[&user.map(|a| a.id).unwrap_or("<none>".o())]).await?;
		let only_validate = only_validate.unwrap_or(false);
		let new_self = Self {
			gql_ctx,
			tx,
			only_validate,
			rls_enabled: AtomicBool::new(false),
			supports_post_commit_tasks: AtomicBool::new(false),
			post_commit_tasks: Mutex::new(Vec::new()),
		}; // rls not enabled quite yet; we'll do that in a moment

		// Some commands (eg. deleteNode) need foreign-key contraint-deferring till end of transaction, so just do so always.
		// This is safer, since it protects against "forgotten deferral" in commands where an fk-constraint is *temporarily violated* -- but only in an "uncommon conditional branch".
		// (Deferring always is not much of a negative anyway; instant constraint-checking doesn't improve debugging much in this context, since fk-violations are generally easy to identify once triggered.)
		defer_constraints(&new_self.tx).await?;

		// if bypass_rls is false, then enforce rls-policies (for this transaction) by switching to the "rls_obeyer" role
		if !bypass_rls {
			new_self.enable_rls().await?;
		}

		Ok(new_self)
	}

	// high-level constructors
	pub async fn new_read(anchor: &'a mut DataAnchorFor1<PGClientObject>, gql_ctx: &'a async_graphql::Context<'a>, bypass_rls: bool) -> Result<AccessorContext<'a>, Error> {
		Ok(Self::new_read_base(anchor, Some(gql_ctx), &get_app_state_from_gql_ctx(gql_ctx).db_pool, try_get_user_jwt_data_from_gql_ctx(gql_ctx).await?, bypass_rls, IsolationLevel::Serializable).await?)
	}
	pub async fn new_write(anchor: &'a mut DataAnchorFor1<PGClientObject>, gql_ctx: &'a async_graphql::Context<'a>, bypass_rls: bool) -> Result<AccessorContext<'a>, Error> {
		Ok(Self::new_write_base(anchor, Some(gql_ctx), &get_app_state_from_gql_ctx(gql_ctx).db_pool, try_get_user_jwt_data_from_gql_ctx(gql_ctx).await?, bypass_rls).await?)
	}
	pub async fn new_write_advanced(anchor: &'a mut DataAnchorFor1<PGClientObject>, gql_ctx: &'a async_graphql::Context<'a>, bypass_rls: bool, only_validate: Option<bool>) -> Result<AccessorContext<'a>, Error> {
		Ok(Self::new_write_advanced_base(anchor, Some(gql_ctx), &get_app_state_from_gql_ctx(gql_ctx).db_pool, try_get_user_jwt_data_from_gql_ctx(gql_ctx).await?, bypass_rls, only_validate).await?)
	}

	// other methods
	pub async fn enable_rls(&self) -> Result<(), Error> {
		ensure!(!self.rls_enabled.load(Ordering::SeqCst), "RLS is already enabled. Since our current usages are simple, this is unexpected, and thus considered an error.");
		self.tx.execute("SET LOCAL ROLE rls_obeyer", &[]).await?;
		self.rls_enabled.store(true, Ordering::SeqCst);
		/*self.tx.execute("SET LOCAL ROLE rls_obeyer", &[]).await?.map_err(|err| {
			// if we hit an error while trying to re-enable RLS, then just kill the pg-pool connection (defensive programming vs tricks/exploits)
			self.tx.client().__private_api_close();
			err
		})?);*/
		Ok(())
	}
	pub async fn disable_rls(&self) -> Result<(), Error> {
		ensure!(self.rls_enabled.load(Ordering::SeqCst), "RLS is already disabled. Since our current usages are simple, this is unexpected, and thus considered an error.");
		self.tx.execute("RESET ROLE", &[]).await?;
		self.rls_enabled.store(false, Ordering::SeqCst);
		Ok(())
	}
	pub async fn with_rls_disabled<Fut: Future<Output = Result<(), Error>>>(&self, f: impl FnOnce() -> Fut, simple_err_for_client: Option<&str>) -> Result<(), Error> {
		self.disable_rls().await?;
		let Err(err) = f().await else {
			self.enable_rls().await?;
			return Ok(());
		};
		// Re-enable RLS before returning. If `f()` caused a Postgres error (eg. 40001 serialization failure), the tx is already aborted
		// and `SET LOCAL ROLE rls_obeyer` fails with 25P02 (`in_failed_sql_transaction`); suppress ONLY 25P02 so we don't mask the real error,
		// while propagating any unexpected failure to re-enable RLS on a still-live transaction.
		if let Err(re_err) = self.enable_rls().await {
			if !crate::db::transactions::is_pg_tx_aborted_error(&re_err) {
				error!("Failed to re-enable RLS on live transaction after error in with_rls_disabled. @reEnableErr:{:?} @originalErr:{:?}", re_err, err);
				return Err(re_err);
			}
		}
		let is_retryable = crate::db::transactions::is_pg_retryable_concurrency_error(&err);
		match simple_err_for_client {
			None => Err(err),
			Some(simple_err_for_client) => {
				if is_retryable {
					// Preserve retryability for `command_boilerplate!` without exposing RLS-disabled SQL/params if retries are exhausted or caller does not retry.
					warn!("{} (retryable Postgres concurrency error) @fullError:{:?}", simple_err_for_client, err);
					Err(Error::new(crate::db::transactions::SanitizedRetryableConcurrencyError { message: simple_err_for_client.to_owned() }))
				} else {
					// log full error to app-server log, but return a generic error to client (we generally don't want data from rls-disabled block to be leaked to client)
					error!("{} @fullError:{:?}", simple_err_for_client, err);
					Err(anyhow!("{}", simple_err_for_client))
				}
			},
		}
	}
	/// Marks this context as managed by a runner that will drain and execute `take_post_commit_tasks()` after `tx.commit()`.
	pub fn enable_post_commit_tasks(&self) {
		self.supports_post_commit_tasks.store(true, Ordering::SeqCst);
	}
	pub fn supports_post_commit_tasks(&self) -> bool {
		self.supports_post_commit_tasks.load(Ordering::SeqCst)
	}
	/// Registers a task to run on a fresh pooled connection (default READ COMMITTED) after this transaction commits.
	/// Tasks are automatically discarded if the transaction rolls back, is retried, or runs with `only_validate = true`.
	pub fn add_post_commit_task<F, Fut>(&self, task: F)
	where
		F: FnOnce(DBPool) -> Fut + Send + 'static,
		Fut: Future<Output = Result<(), Error>> + Send + 'static,
	{
		let mut guard = self.post_commit_tasks.lock().unwrap_or_else(|e| e.into_inner());
		guard.push(Box::new(move |db_pool| Box::pin(task(db_pool))));
	}
	pub fn take_post_commit_tasks(&self) -> Vec<PostCommitTask> {
		let mut guard = self.post_commit_tasks.lock().unwrap_or_else(|e| e.into_inner());
		std::mem::take(&mut *guard)
	}
}
/*pub struct TxTempAdminUpgradeWrapper<'a> {
	pub ctx: &'a AccessorContext<'a>,
}
impl<'a> Drop for TxTempAdminUpgradeWrapper<'a> {
	fn drop(&mut self) {
		self.ctx.set_tx_role_restricted().await.unwrap();
	}
}*/

pub async fn get_db_entry<'a, T: DeserializeOwned>(ctx: &AccessorContext<'a>, table_name: &str, filter_json: &Option<FilterInput>) -> Result<T, Error> {
	let result_option = get_db_entry_base(ctx, table_name, filter_json).await?;
	let result = result_option.ok_or(anyhow!(r#"No entries found in table "{table_name}" matching filter:{filter_json:?}"#))?;
	Ok(result)
}
pub async fn get_db_entries<'a, T: DeserializeOwned>(ctx: &AccessorContext<'a>, table_name: &str, filter_json: &Option<FilterInput>) -> Result<Vec<T>, Error> {
	get_db_entries_base(ctx, table_name, filter_json).await
}

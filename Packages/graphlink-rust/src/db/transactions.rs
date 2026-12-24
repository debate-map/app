use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use crate::anyhow::{Error, anyhow};
use crate::async_graphql;
use crate::serde::Serialize;
use crate::tokio_postgres;
use crate::tokio_postgres::{IsolationLevel, Row, error::SqlState};
use crate::utils::general::data_anchor::{DataAnchor, DataAnchorFor1};
use deadpool_postgres::{Pool, Transaction};
use futures_util::TryStreamExt;

use crate::store::storage::get_app_state_from_gql_ctx;
use crate::utils::general::type_aliases::DBPool;
use crate::{FilterInput, PGClientObject, QueryFilter, SQLFragment, get_entries_in_collection_base};

pub async fn get_client_from_gql_ctx<'a>(ctx: &async_graphql::Context<'_>) -> Result<PGClientObject, Error> {
	let pool = &get_app_state_from_gql_ctx(ctx).db_pool;
	Ok(pool.get().await.unwrap())
}
/// You should almost always use `AccessorContext::new_read` (or variant) instead, since that's higher-level and will handle RLS and such for you. (safer)
pub async fn start_read_transaction<'a>(anchor: &'a mut DataAnchorFor1<PGClientObject>, db_pool: &DBPool, isolation_level: IsolationLevel) -> Result<Transaction<'a>, Error> {
	// get client, then store it in anchor object the caller gave us a mut-ref to
	*anchor = DataAnchor::holding1(db_pool.get().await?);
	// now retrieve client from storage-slot we assigned to in the previous line
	let client = anchor.val1.as_mut().unwrap();

	#[rustfmt::skip]
    let tx = client.build_transaction()
        //.isolation_level(tokio_postgres::IsolationLevel::Serializable).start().await?;
        // use with serializable+deferrable+readonly, so that the transaction is guaranteed to not fail (see doc for "deferrable") [there may be a better way] 
        .isolation_level(isolation_level).deferrable(true).read_only(true)
        .start().await?;
	Ok(tx)
}
/// You should almost always use `AccessorContext::new_write` (or variant) instead, since that's higher-level and will handle RLS and such for you. (safer)
pub async fn start_write_transaction<'a>(anchor: &'a mut DataAnchorFor1<PGClientObject>, db_pool: &DBPool) -> Result<Transaction<'a>, Error> {
	// get client, then store it in anchor object the caller gave us a mut-ref to
	*anchor = DataAnchor::holding1(db_pool.get().await?);
	// now retrieve client from storage-slot we assigned to in the previous line
	let client = anchor.val1.as_mut().unwrap();

	#[rustfmt::skip]
    let tx = client.build_transaction()
        .isolation_level(tokio_postgres::IsolationLevel::Serializable).deferrable(true) // todo: confirm whether this should be deferrable:true or not
        .start().await?;
	Ok(tx)
}

pub const MAX_COMMAND_CONCURRENCY_RETRIES: u32 = 8;

static RETRY_JITTER_COUNTER: AtomicU64 = AtomicU64::new(1);

/// Marker error wrapper used when a retryable PostgreSQL concurrency error (`40001` / `40P01`)
/// occurred inside an RLS-disabled block and must be sanitized for clients without losing retryability.
#[derive(Debug)]
pub struct SanitizedRetryableConcurrencyError {
	pub message: String,
}
impl std::fmt::Display for SanitizedRetryableConcurrencyError {
	fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
		write!(f, "{}", self.message)
	}
}
impl std::error::Error for SanitizedRetryableConcurrencyError {}

/// Returns true if `err` represents a retryable PostgreSQL concurrency error:
/// SQLSTATE `40001` (`serialization_failure`) or `40P01` (`deadlock_detected`),
/// or a sanitized wrapper preserving one from an RLS-disabled block.
pub fn is_pg_retryable_concurrency_error(err: &Error) -> bool {
	for cause in err.chain() {
		if let Some(pg_err) = cause.downcast_ref::<tokio_postgres::Error>()
			&& let Some(code) = pg_err.code()
			&& (*code == SqlState::T_R_SERIALIZATION_FAILURE || *code == SqlState::T_R_DEADLOCK_DETECTED)
		{
			return true;
		}
		if cause.downcast_ref::<SanitizedRetryableConcurrencyError>().is_some() {
			return true;
		}
	}
	false
}

/// Returns true if `err` represents PostgreSQL SQLSTATE `25P02` (`in_failed_sql_transaction`).
pub fn is_pg_tx_aborted_error(err: &Error) -> bool {
	err.chain().any(|cause| cause.downcast_ref::<tokio_postgres::Error>().and_then(tokio_postgres::Error::code).is_some_and(|code| *code == SqlState::IN_FAILED_SQL_TRANSACTION))
}

/// Returns true if `err` originated from a PostgreSQL database error (meaning the current transaction may be aborted).
pub fn has_pg_db_error(err: &Error) -> bool {
	err.chain().any(|cause| cause.downcast_ref::<tokio_postgres::Error>().is_some_and(|pg_err| pg_err.as_db_error().is_some()))
}

/// Exponential backoff with per-retry jitter (avoids macOS 1us clock granularity and prevents concurrent retries from stampeding in lockstep).
pub fn retry_backoff_duration(attempt: u32) -> Duration {
	let base_ms = 20u64.saturating_mul(1u64 << attempt.saturating_sub(1).min(4));
	let seq = RETRY_JITTER_COUNTER.fetch_add(1, Ordering::Relaxed);
	let micros = SystemTime::now().duration_since(UNIX_EPOCH).map_or(0, |d| u64::from(d.subsec_micros()));
	let jitter_ms = seq.wrapping_mul(37).wrapping_add(micros) % (base_ms + 1);
	Duration::from_millis(base_ms + jitter_ms)
}

#[cfg(test)]
mod tests {
	use super::*;

	#[test]
	fn detects_sanitized_retryable_error_and_ignores_spoofed_text() {
		let sanitized = Error::new(SanitizedRetryableConcurrencyError { message: "Failed to notify subscribers.".to_owned() }).context("outer context");
		assert!(is_pg_retryable_concurrency_error(&sanitized));

		// Arbitrary string errors containing PG concurrency phrases (e.g. from user-controlled node text) must NOT trigger retries.
		let spoofed_ser = anyhow!("New link is invalid. @childText(Some(\"could not serialize access\"))");
		assert!(!is_pg_retryable_concurrency_error(&spoofed_ser));
		let spoofed_dl = anyhow!("Validation failed: deadlock detected in user input");
		assert!(!is_pg_retryable_concurrency_error(&spoofed_dl));
		let other_err = anyhow!("Permission denied: cannot modify node");
		assert!(!is_pg_retryable_concurrency_error(&other_err));
	}

	#[test]
	fn retry_backoff_scales_and_caps() {
		let d1 = retry_backoff_duration(1);
		let d5 = retry_backoff_duration(5);
		assert!(d1 >= Duration::from_millis(20) && d1 <= Duration::from_millis(40));
		assert!(d5 >= Duration::from_millis(320) && d5 <= Duration::from_millis(640));
	}
}

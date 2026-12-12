use crate::{
	anyhow::{anyhow, bail, Error},
	cf, handle_generic_gql_collection_subscription_base,
	itertools::Itertools,
	once_cell::sync::Lazy,
	serde_json::{self, json},
	store::storage::AppStateArc,
	to_anyhow, tokio,
	tracing::error,
	utils::general::time::tokio_sleep,
	apply_list_change, AccessPolicy, ListChange, ListChangeCore, ListChangeType, ListChange_AccessPolicy, ListChange_User, ToOwnedV, User, UserJWTData,
};
use async_graphql::Object;
use futures_util::StreamExt;
use rust_macros::wrap_slow_macros;
use std::{
	collections::{HashMap, HashSet},
	sync::Mutex,
};

pub fn start_db_live_cache(app_state: AppStateArc) {
	let app_state_c1 = app_state.clone();
	// keep the ADMIN_USER_IDS_CACHE up to date
	tokio::spawn(async move {
		loop {
			let system_user_jwt = UserJWTData { id: cf().system_user_id.o(), email: cf().system_user_email.o(), readOnly: Some(true) };
			let mut stream = handle_generic_gql_collection_subscription_base::<User, ListChange_User>(
				app_state_c1.live_queries.clone(),
				Some(system_user_jwt),
				"users".o(),
				Some(json!({
					// todo: once live-query system supports matching on jsonb subfields, use that here
				})),
				None,
				None,
				|core| <ListChange_User as ListChange<_>>::from(core),
			)
			.await;
			let mut users_by_id: HashMap<String, User> = HashMap::new();
			if let Result::<(), Error>::Err(err) = try {
				loop {
					let next_stream_result = stream.next().await.ok_or(anyhow!("Stream unexpectedly ended."))?;
					apply_list_change(&mut users_by_id, next_stream_result.map_err(Error::from)?.core, |a| a.id.to_string());
					// for now, we must filter to admin users here, because live-query system doesn't support matching on jsonb subfields yet
					let admin_users = users_by_id.values().filter(|a| a.permissionGroups.admin).collect_vec();

					let admin_user_ids: HashSet<String> = admin_users.into_iter().map(|a| a.id.to_string()).collect();
					let mut cache = ADMIN_USER_IDS_CACHE.lock().map_err(to_anyhow)?;
					*cache = admin_user_ids;
				}
			} {
				error!("Error in db-live-cache updater for ACCESS_POLICIES_CACHE. Restarting live-query in a moment. @err:{:?}", err);
				tokio_sleep(1000).await;
				continue;
			}
		}
	});

	let app_state_c2 = app_state.clone();
	// keep the ACCESS_POLICIES_CACHE up to date
	tokio::spawn(async move {
		loop {
			let system_user_jwt = UserJWTData { id: cf().system_user_id.o(), email: cf().system_user_email.o(), readOnly: Some(true) };
			let mut stream = handle_generic_gql_collection_subscription_base::<AccessPolicy, ListChange_AccessPolicy>(app_state_c2.live_queries.clone(), Some(system_user_jwt), "access_policies".o(), None, None, None, |core| <ListChange_AccessPolicy as ListChange<_>>::from(core)).await;
			let mut access_policies_map: HashMap<String, AccessPolicy> = HashMap::new();
			if let Result::<(), Error>::Err(err) = try {
				loop {
					let next_stream_result = stream.next().await.ok_or(anyhow!("Stream unexpectedly ended."))?;
					apply_list_change(&mut access_policies_map, next_stream_result.map_err(Error::from)?.core, |a| a.id.to_string());

					let mut cache = ACCESS_POLICIES_CACHE.lock().map_err(to_anyhow)?;
					*cache = access_policies_map.clone();
				}
			} {
				error!("Error in db-live-cache updater for ACCESS_POLICIES_CACHE. Restarting live-query in a moment. @err:{:?}", err);
				tokio_sleep(1000).await;
				continue;
			}
		}
	});
}

static ADMIN_USER_IDS_CACHE: Lazy<Mutex<HashSet<String>>> = Lazy::new(|| Mutex::new(HashSet::new()));
pub fn get_admin_user_ids_cached() -> Result<HashSet<String>, Error> {
	let cache = ADMIN_USER_IDS_CACHE.lock().map_err(to_anyhow)?;
	let result: HashSet<String> = cache.iter().cloned().collect();
	if result.len() == 0 {
		bail!("Admin user-ids has not yet been populated in the db-live-cache.");
	}
	Ok(result)
}

static ACCESS_POLICIES_CACHE: Lazy<Mutex<HashMap<String, AccessPolicy>>> = Lazy::new(|| Mutex::new(HashMap::new()));
pub fn get_access_policy_cached(policy_id: &str) -> Result<AccessPolicy, Error> {
	let cache = ACCESS_POLICIES_CACHE.lock().map_err(to_anyhow)?;
	let result = cache.get(policy_id).cloned().ok_or_else(|| anyhow!("Policy \"{}\" not found in cache. @policies_in_cache_count:{}", policy_id, cache.len()))?;
	Ok(result)
}

// todo: maybe add listener on `global_data` table's `dbReadOnly` field, and use it to block new write-transactions (eg. during migrations)

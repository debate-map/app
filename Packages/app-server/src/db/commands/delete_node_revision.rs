use graphlink_rust::{AccessorContext, DataAnchorFor1, GQLError, new_uuid_v4_as_b64, time_since_epoch_ms_i64};
use rust_shared::anyhow::{Error, anyhow, bail};
use rust_shared::async_graphql::Object;
use rust_shared::async_graphql::{ID, InputObject, SimpleObject};
use rust_shared::db_constants::SYSTEM_USER_ID;
use rust_shared::rust_macros::wrap_slow_macros;
use rust_shared::serde::{Deserialize, Serialize};
use rust_shared::serde_json::{Value, json};
use rust_shared::utils::type_aliases::JSONValue;
use rust_shared::{anyhow, async_graphql, serde_json};
use tracing::info;

use crate::db::access_policies::get_access_policy;
use crate::db::commands::_command::{command_boilerplate, delete_db_entry_by_id, gql_placeholder};
use crate::db::general::permission_helpers::assert_user_can_delete;
use crate::db::general::sign_in_::jwt_utils::{get_user_info_from_gql_ctx, resolve_jwt_to_user_info};
use crate::db::node_revisions::{NodeRevision, NodeRevisionInput, get_node_revision};
use crate::db::nodes::get_node;
use crate::db::users::User;

use super::_command::{NoExtras, upsert_db_entry_by_id_for_struct};

wrap_slow_macros! {

#[derive(Default)] pub struct MutationShard_DeleteNodeRevision;
#[Object] impl MutationShard_DeleteNodeRevision {
	async fn delete_node_revision(&self, gql_ctx: &async_graphql::Context<'_>, input: DeleteNodeRevisionInput, only_validate: Option<bool>) -> Result<DeleteNodeRevisionResult, GQLError> {
		command_boilerplate!(gql_ctx, input, only_validate, delete_node_revision);
	}
}

#[derive(InputObject, Serialize, Deserialize, Clone)]
pub struct DeleteNodeRevisionInput {
	pub id: String,
}

#[derive(SimpleObject, Debug)]
pub struct DeleteNodeRevisionResult {
	#[graphql(name = "_useTypenameFieldInstead")] __: String,
}

}

pub async fn delete_node_revision(ctx: &AccessorContext<'_>, actor: &User, _is_root: bool, input: DeleteNodeRevisionInput, _extras: NoExtras) -> Result<DeleteNodeRevisionResult, Error> {
	let DeleteNodeRevisionInput { id } = input;

	let rev = get_node_revision(&ctx, &id).await?;
	assert_user_can_delete(&ctx, &actor, &rev).await?;

	delete_db_entry_by_id(&ctx, "nodeRevisions".to_owned(), id.to_string()).await?;

	Ok(DeleteNodeRevisionResult { __: gql_placeholder() })
}

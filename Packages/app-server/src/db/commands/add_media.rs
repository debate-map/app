use graphlink_rust::{AccessorContext, DataAnchorFor1, GQLError, new_uuid_v4_as_b64, time_since_epoch_ms_i64};
use rust_shared::anyhow::{Error, anyhow};
use rust_shared::async_graphql::Object;
use rust_shared::async_graphql::{ID, InputObject, SimpleObject};
use rust_shared::db_constants::SYSTEM_USER_ID;
use rust_shared::rust_macros::wrap_slow_macros;
use rust_shared::serde::{Deserialize, Serialize};
use rust_shared::serde_json::{Value, json};
use rust_shared::utils::type_aliases::JSONValue;
use rust_shared::{anyhow, async_graphql, serde_json};
use tracing::info;

use crate::db::commands::_command::command_boilerplate;
use crate::db::general::sign_in_::jwt_utils::{get_user_info_from_gql_ctx, resolve_jwt_to_user_info};
use crate::db::medias::{Media, MediaInput};
use crate::db::users::User;

use super::_command::{NoExtras, upsert_db_entry_by_id_for_struct};

wrap_slow_macros! {

#[derive(Default)] pub struct MutationShard_AddMedia;
#[Object] impl MutationShard_AddMedia {
	async fn add_media(&self, gql_ctx: &async_graphql::Context<'_>, input: AddMediaInput, only_validate: Option<bool>) -> Result<AddMediaResult, GQLError> {
		command_boilerplate!(gql_ctx, input, only_validate, add_media);
	}
}

#[derive(InputObject, Serialize, Deserialize, Clone)]
pub struct AddMediaInput {
	pub media: MediaInput,
}

#[derive(SimpleObject, Debug)]
pub struct AddMediaResult {
	pub id: String,
}

}

pub async fn add_media(ctx: &AccessorContext<'_>, actor: &User, _is_root: bool, input: AddMediaInput, _extras: NoExtras) -> Result<AddMediaResult, Error> {
	let AddMediaInput { media: media_ } = input;

	let media = Media {
		// set by server
		id: ID(new_uuid_v4_as_b64()),
		creator: actor.id.to_string(),
		createdAt: time_since_epoch_ms_i64(),
		// pass-through
		accessPolicy: media_.accessPolicy,
		name: media_.name,
		r#type: media_.r#type,
		url: media_.url,
		description: media_.description,
	};

	//assert_user_is_mod(&user_info)?;
	if !actor.permissionGroups.r#mod {
		Err(anyhow!("Only moderators can add media currently. (till review/approval system is implemented)"))?
	}
	upsert_db_entry_by_id_for_struct(&ctx, "medias".to_owned(), media.id.to_string(), media.clone()).await?;

	Ok(AddMediaResult { id: media.id.to_string() })
}

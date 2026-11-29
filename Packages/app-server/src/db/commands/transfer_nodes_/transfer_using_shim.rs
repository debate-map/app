use std::fmt::{Display, Formatter};

use graphlink_rust::{AccessorContext, DataAnchorFor1, GQLError, OrderKey, ToOwnedV, new_uuid_v4_as_b64, time_since_epoch_ms_i64, to_anyhow};
use rust_shared::anyhow::{Context, Error, anyhow, bail, ensure};
use rust_shared::async_graphql::Object;
use rust_shared::async_graphql::{Enum, ID, InputObject, SimpleObject};
use rust_shared::db_constants::SYSTEM_USER_ID;
use rust_shared::rust_macros::wrap_slow_macros;
use rust_shared::serde::{Deserialize, Serialize};
use rust_shared::serde_json::{Value, json};
use rust_shared::utils::type_aliases::JSONValue;
use rust_shared::{anyhow, async_graphql, serde_json};
use tracing::info;

use crate::db::_shared::path_finder::search_up_from_node_for_node_matching_x;
use crate::db::commands::_command::{CanOmit, command_boilerplate};
use crate::db::commands::add_node_link::{AddNodeLinkInput, add_node_link};
use crate::db::commands::delete_node::{DeleteNodeInput, delete_node};
use crate::db::commands::delete_node_link::{self, DeleteNodeLinkInput, delete_node_link};
use crate::db::commands::transfer_nodes::{NodeInfoForTransfer, TransferResult};
use crate::db::general::sign_in_::jwt_utils::{get_user_info_from_gql_ctx, resolve_jwt_to_user_info};
use crate::db::node_links::{ChildGroup, ClaimForm, NodeLinkInput, Polarity, get_first_link_under_parent, get_highest_order_key_under_parent, get_node_links};
use crate::db::node_phrasings::NodePhrasing_Embedded;
use crate::db::node_revisions::{NodeRevision, NodeRevisionInput};
use crate::db::nodes::get_node;
use crate::db::nodes_::_node::{ArgumentType, NodeInput};
use crate::db::nodes_::_node_type::NodeType;
use crate::db::users::User;

use super::super::_command::{NoExtras, gql_placeholder, tbd, upsert_db_entry_by_id_for_struct};
use super::super::_shared::add_node::add_node;
use super::super::add_child_node::{AddChildNodeInput, add_child_node};

pub struct TransferResult_Shim {
	pub new_argument_wrapper_id: String,
}

pub async fn transfer_using_shim(ctx: &AccessorContext<'_>, actor: &User, transfer: &NodeInfoForTransfer, _prev_transfer_result: Option<&TransferResult>, node_id: &str) -> Result<TransferResult, Error> {
	let node = get_node(&ctx, node_id).await?;
	let new_parent_id = transfer.newParentID.clone().ok_or(anyhow!("For transfer of type \"shim\", newParentID must be specified."))?;
	let order_key_for_new_node = get_highest_order_key_under_parent(&ctx, Some(&new_parent_id)).await?.next()?;

	let argument_wrapper = NodeInput {
		accessPolicy: transfer.newAccessPolicyID.clone().unwrap_or(node.accessPolicy),
		r#type: NodeType::argument,
		rootNodeForMap: None,
		multiPremiseArgument: None,
		argumentType: Some(ArgumentType::all),
		//extras: json!({}),
		extras: CanOmit::None,
	};
	let argument_wrapper_revision = NodeRevisionInput {
		phrasing: NodePhrasing_Embedded { text_base: "".o(), ..Default::default() },
		// defaults
		node: None,
		displayDetails: None,
		attachments: vec![],
	};

	let add_child_node_input = AddChildNodeInput {
		mapID: None,
		parentID: new_parent_id,
		node: argument_wrapper,
		revision: argument_wrapper_revision,
		link: NodeLinkInput {
			group: transfer.childGroup,
			orderKey: order_key_for_new_node,
			polarity: Some(transfer.argumentPolarity.unwrap_or(Polarity::supporting)),
			// defaults
			parent: None,
			child: None,
			form: None,
			seriesAnchor: None,
			seriesEnd: None,
		},
		incrementEdits: Some(false),
	};
	let result = add_child_node(&ctx, actor, false, add_child_node_input, Default::default()).await?;

	Ok(TransferResult::Shim(TransferResult_Shim { new_argument_wrapper_id: result.nodeID }))
}

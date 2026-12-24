use futures_util::future::join_all;
use futures_util::{Stream, TryFutureExt, stream};
use graphlink_rust::{AccessorContext, FilterInput, GQLError, SubError, get_db_entry, handle_generic_gql_collection_query, handle_generic_gql_doc_query, to_gql_err};
use rust_shared::anyhow::{Error, anyhow, bail};
use rust_shared::async_graphql::{self, Enum};
use rust_shared::async_graphql::{Context, ID, InputObject, Object, OutputType, Schema, SimpleObject, Subscription};
use rust_shared::indexmap::IndexMap;
use rust_shared::rust_macros::wrap_slow_macros;
use rust_shared::serde;
use rust_shared::serde::{Deserialize, Serialize};
use rust_shared::serde_json;
use rust_shared::serde_json::json;
use rust_shared::tokio_postgres::{Client, Row};
use rust_shared::utils::type_aliases::JSONValue;

use crate::gql_set_impl;
use crate::utils::db::generic_handlers::subscriptions::{GQLSet, handle_generic_gql_collection_subscription, handle_generic_gql_doc_subscription};
use crate::utils::db::pg_row_to_json::postgres_row_to_struct;

use super::general::permission_helpers::{assert_user_can_delete, is_user_creator_or_mod};
use super::node_links::get_node_links;
use super::nodes_::_node::Node;
use super::nodes_::_node_type::NodeType;
use super::users::User;

wrap_slow_macros! {

gql_set_impl!(Node);

#[derive(Default)] pub struct QueryShard_Node;
#[Object] impl QueryShard_Node {
	async fn nodes(&self, ctx: &Context<'_>, filter: Option<FilterInput>) -> Result<Vec<Node>, GQLError> {
		handle_generic_gql_collection_query(ctx, "nodes", filter).await
	}
	async fn node(&self, ctx: &Context<'_>, id: String) -> Result<Option<Node>, GQLError> {
		handle_generic_gql_doc_query(ctx, "nodes", id).await
	}
}

#[derive(Default)] pub struct SubscriptionShard_Node;
#[Subscription] impl SubscriptionShard_Node {
	async fn nodes<'a>(&self, ctx: &'a Context<'_>, filter: Option<FilterInput>, cached_entry_hashes: Option<std::collections::HashMap<String, String>>) -> impl Stream<Item = Result<GQLSet_Node, SubError>> + 'a + use<'a> {
		handle_generic_gql_collection_subscription::<Node, GQLSet_Node>(ctx, "nodes", filter, cached_entry_hashes, None).await
	}
	async fn node<'a>(&self, ctx: &'a Context<'_>, id: String) -> impl Stream<Item = Result<Option<Node>, SubError>> + 'a + use<'a> {
		handle_generic_gql_doc_subscription::<Node>(ctx, "nodes", id).await
	}
}

}

#[rustfmt::skip]
pub async fn get_node(ctx: &AccessorContext<'_>, id: &str) -> Result<Node, Error> {
    get_db_entry(ctx, "nodes", &Some(json!({
        "id": {"equalTo": id}
    }))).await
}

/// Does not include mirror-children atm.
pub async fn get_node_children(ctx: &AccessorContext<'_>, node_id: &str) -> Result<Vec<Node>, Error> {
	let child_links = get_node_links(ctx, Some(node_id), None).await?;
	//let result = child_links.iter().map(|link| get_node(ctx, &link.child).await?);
	let mut result = vec![];
	for link in child_links {
		result.push(get_node(ctx, &link.child).await?);
	}
	Ok(result)
}

/// Does not include mirror-parents.
pub async fn get_node_parents(ctx: &AccessorContext<'_>, node_id: &str) -> Result<Vec<Node>, Error> {
	let child_links = get_node_links(ctx, None, Some(node_id)).await?;
	//let result = child_links.iter().map(|link| get_node(ctx, &link.parent).await?);
	let mut result = vec![];
	for link in child_links {
		result.push(get_node(ctx, &link.parent).await?);
	}
	Ok(result)
}

// sync:js
pub async fn is_root_node(ctx: &AccessorContext<'_>, node: &Node) -> Result<bool, Error> {
	if node.r#type != NodeType::category {
		return Ok(false);
	}
	let parents = get_node_links(ctx, None, Some(node.id.as_str())).await?;
	if parents.len() != 0 {
		return Ok(false);
	} // todo: probably change this (map root-nodes can have "parents" now I think, due to restructuring)
	Ok(true)
}

/// Error thrown while checking if a user can delete a node.
#[derive(thiserror::Error, Debug)]
pub enum NodeDeleteAssertionError {
	#[error("Cannot delete node #{}, since you are not the owner of this node. (or a mode)", .0.to_string())]
	NoPermission(ID),

	#[error("Cannot delete node #{}, since it has more than one parent. Try unlinking it instead.", .0.to_string())]
	HasMultipleParents(ID),

	#[error("Cannot delete node #{}, since it's the root-node of a map.", .0.to_string())]
	IsRootNode(ID),

	#[error("Cannot delete this node (#{}) until all its children have been unlinked or deleted.", .0.to_string())]
	HasChildren(ID),

	/// Errors that are more generic and caused by some operation
	/// rather than some constraint check (eg. getting data from the db).
	/// Transparently wraps `anyhow::Error` so typed DB errors (eg. 40001/40P01) remain inspectable for retries.
	#[error(transparent)]
	Unknown(#[from] Error),
}

// sync:js[CheckUserCanDeleteNode]
/// Checks if the user can delete a node.
pub async fn assert_user_can_delete_node(ctx: &AccessorContext<'_>, actor: &User, node: &Node, for_map_delete: bool, for_recursive_comments_delete: bool, parents_to_ignore: Vec<String>, children_to_ignore: Vec<String>) -> Result<(), NodeDeleteAssertionError> {
	let skip_perm_check = for_recursive_comments_delete && node.r#type == NodeType::comment;
	if !skip_perm_check {
		// first check generic delete permissions
		assert_user_can_delete(&ctx, &actor, node).await.map_err(|e| {
			if graphlink_rust::is_pg_retryable_concurrency_error(&e) || graphlink_rust::has_pg_db_error(&e) {
				NodeDeleteAssertionError::Unknown(e)
			} else {
				NodeDeleteAssertionError::NoPermission(node.id.clone())
			}
		})?;
		//	let base_text = format!("Cannot delete node #{}, since ", node.id.as_str());
		//
		//	// todo: I think this should be removed now, since permissions are handled by generic access-policy check above
		if !is_user_creator_or_mod(actor, &node.creator) {
			return Err(NodeDeleteAssertionError::NoPermission(node.id.clone()));
		}
	}

	let parent_links = get_node_links(ctx, None, Some(node.id.as_str())).await.map_err(NodeDeleteAssertionError::Unknown)?;

	if parent_links.into_iter().map(|a| a.parent).filter(|a| !parents_to_ignore.contains(a)).collect::<Vec<String>>().len() > 1 {
		return Err(NodeDeleteAssertionError::HasMultipleParents(node.id.clone()));
	}

	if is_root_node(ctx, &node).await.map_err(NodeDeleteAssertionError::Unknown)? && !for_map_delete {
		return Err(NodeDeleteAssertionError::IsRootNode(node.id.clone()));
	}

	let child_links = get_node_links(ctx, Some(node.id.as_str()), None).await.map_err(NodeDeleteAssertionError::Unknown)?;
	if child_links.into_iter().map(|a| a.child).filter(|a| !children_to_ignore.contains(a)).next().is_some() {
		return Err(NodeDeleteAssertionError::HasChildren(node.id.clone()));
	}

	Ok(())
}

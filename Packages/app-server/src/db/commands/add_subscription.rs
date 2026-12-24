use super::_command::{NoExtras, delete_db_entry_by_id};
use crate::db::{
	commands::_command::{command_boilerplate, upsert_db_entry_by_id_for_struct},
	general::permission_helpers::assert_user_can_add_child,
	nodes::get_node,
	subscriptions::{self, Subscription},
	users::User,
};
use graphlink_rust::{AccessorContext, GQLError, JSONValue, ToOwnedV, get_db_entry_base, new_uuid_v4_as_b64, time_since_epoch_ms_i64, to_entry_json};
use rust_shared::anyhow::{Context, Error, anyhow};
use rust_shared::{async_graphql, serde_json};
use rust_shared::{
	async_graphql::{ID, InputObject, Object, SimpleObject},
	serde_json::json,
};
use serde::{Deserialize, Serialize};
use std::ops::Sub;

#[derive(InputObject, Deserialize, Serialize, Clone)]
pub struct AddSubscriptionInput {
	pub node: String,
	pub addChildNode: Option<bool>,
	pub deleteNode: Option<bool>,
	pub addNodeLink: Option<bool>,
	pub deleteNodeLink: Option<bool>,
	pub addNodeRevision: Option<bool>,
	pub setNodeRating: Option<bool>,
}

pub struct AddSubscriptionInputBuilder {
	pub node: String,
	pub addChildNode: Option<bool>,
	pub deleteNode: Option<bool>,
	pub addNodeLink: Option<bool>,
	pub deleteNodeLink: Option<bool>,
	pub addNodeRevision: Option<bool>,
	pub setNodeRating: Option<bool>,
}

impl AddSubscriptionInputBuilder {
	pub fn new(node: String) -> Self {
		Self { node, addChildNode: None, deleteNode: None, addNodeLink: None, deleteNodeLink: None, addNodeRevision: None, setNodeRating: None }
	}

	pub fn build(self) -> AddSubscriptionInput {
		AddSubscriptionInput {
			node: self.node,
			addChildNode: self.addChildNode,
			deleteNode: self.deleteNode,
			addNodeLink: self.addNodeLink,
			deleteNodeLink: self.deleteNodeLink,
			addNodeRevision: self.addNodeRevision,
			setNodeRating: self.setNodeRating,
		}
	}

	pub fn with_add_child_node(mut self, value: bool) -> Self {
		self.addChildNode = Some(value);
		self
	}

	pub fn with_delete_node(mut self, value: bool) -> Self {
		self.deleteNode = Some(value);
		self
	}

	pub fn with_add_node_link(mut self, value: bool) -> Self {
		self.addNodeLink = Some(value);
		self
	}

	pub fn with_delete_node_link(mut self, value: bool) -> Self {
		self.deleteNodeLink = Some(value);
		self
	}

	pub fn with_add_node_revision(mut self, value: bool) -> Self {
		self.addNodeRevision = Some(value);
		self
	}

	pub fn with_set_node_rating(mut self, value: bool) -> Self {
		self.setNodeRating = Some(value);
		self
	}
}

#[derive(SimpleObject, Debug, Serialize)]
pub struct AddSubscriptionResult {
	pub id: String,
	pub user: String,
	pub node: String,
	pub addChildNode: bool,
	pub deleteNode: bool,
	pub addNodeLink: bool,
	pub deleteNodeLink: bool,
	pub addNodeRevision: bool,
	pub setNodeRating: bool,
}

#[derive(Default)]
pub struct MutationShard_AddSubscription;
#[Object]
impl MutationShard_AddSubscription {
	async fn add_subscription(&self, gql_ctx: &async_graphql::Context<'_>, input: AddSubscriptionInput, only_validate: Option<bool>) -> Result<AddSubscriptionResult, GQLError> {
		command_boilerplate!(gql_ctx, input, only_validate, add_or_update_subscription);
	}
}

pub async fn add_or_update_subscription(ctx: &AccessorContext<'_>, actor: &User, _is_root: bool, input: AddSubscriptionInput, _extras: NoExtras) -> Result<AddSubscriptionResult, Error> {
	let AddSubscriptionInput { node: nodeID, addChildNode, deleteNode, addNodeLink, deleteNodeLink, addNodeRevision, setNodeRating } = input.clone();

	// Use `get_db_entry_base` (Result<Option<T>, Error>) so real DB errors like Postgres 40001 propagate instead of being treated as "not found".
	let existing_subscription = get_db_entry_base::<Subscription>(
		&ctx,
		"subscriptions",
		&Some(json!({
			"node": {"equalTo": nodeID},
			"user": {"equalTo": actor.id.to_string()}
		})),
	)
	.await?;

	if let Some(mut subscription) = existing_subscription {
		let next_add_child_node = addChildNode.unwrap_or(subscription.addChildNode);
		let next_add_node_link = addNodeLink.unwrap_or(subscription.addNodeLink);
		let next_delete_node = deleteNode.unwrap_or(subscription.deleteNode);
		let next_delete_node_link = deleteNodeLink.unwrap_or(subscription.deleteNodeLink);
		let next_add_node_revision = addNodeRevision.unwrap_or(subscription.addNodeRevision);
		let next_set_node_rating = setNodeRating.unwrap_or(subscription.setNodeRating);

		let changed = next_add_child_node != subscription.addChildNode
			|| next_add_node_link != subscription.addNodeLink
			|| next_delete_node != subscription.deleteNode
			|| next_delete_node_link != subscription.deleteNodeLink
			|| next_add_node_revision != subscription.addNodeRevision
			|| next_set_node_rating != subscription.setNodeRating;

		let should_delete = !next_add_child_node && !next_add_node_link && !next_delete_node && !next_delete_node_link && !next_add_node_revision && !next_set_node_rating;

		if should_delete || changed {
			subscription.addChildNode = next_add_child_node;
			subscription.addNodeLink = next_add_node_link;
			subscription.deleteNode = next_delete_node;
			subscription.deleteNodeLink = next_delete_node_link;
			subscription.addNodeRevision = next_add_node_revision;
			subscription.setNodeRating = next_set_node_rating;
		}
		if should_delete {
			delete_db_entry_by_id(&ctx, "subscriptions".o(), subscription.id.to_string()).await?;
		} else if changed {
			subscription.updatedAt = time_since_epoch_ms_i64();
			upsert_db_entry_by_id_for_struct(&ctx, "subscriptions".o(), subscription.id.to_string(), subscription.clone()).await?;
		}

		Ok(AddSubscriptionResult {
			id: subscription.id.to_string(),
			node: subscription.node.to_string(),
			user: subscription.user.to_string(),
			addChildNode: subscription.addChildNode,
			addNodeLink: subscription.addNodeLink,
			deleteNode: subscription.deleteNode,
			deleteNodeLink: subscription.deleteNodeLink,
			addNodeRevision: subscription.addNodeRevision,
			setNodeRating: subscription.setNodeRating,
		})
	} else {
		let mut subscription = Subscription {
			id: ID(new_uuid_v4_as_b64()),
			node: nodeID,
			user: actor.id.to_string(),
			addChildNode: addChildNode.unwrap_or(false),
			addNodeLink: addNodeLink.unwrap_or(false),
			deleteNode: deleteNode.unwrap_or(false),
			deleteNodeLink: deleteNodeLink.unwrap_or(false),
			addNodeRevision: addNodeRevision.unwrap_or(false),
			setNodeRating: setNodeRating.unwrap_or(false),
			createdAt: time_since_epoch_ms_i64(),
			updatedAt: time_since_epoch_ms_i64(),
		};

		if subscription.addChildNode || subscription.addNodeLink || subscription.deleteNode || subscription.deleteNodeLink || subscription.addNodeRevision || subscription.setNodeRating {
			// Use ON CONFLICT ("user", node) DO UPDATE so two concurrent first-time inserts on the same (user, node)
			// raise a retryable Postgres 40001 serialization error instead of a non-retryable 23505 unique_violation.
			// Merging onto existing `"data"` also preserves `id`, `createdAt`, and unspecified (`None`) flags if ever executed under READ COMMITTED.
			let entry_blob = to_entry_json(&subscription)?.down()?;
			let data = JSONValue::Object(entry_blob.0);
			let row = ctx
				.tx
				.query_one(
					r#"
						INSERT INTO "subscriptions" ("data") VALUES ($1::jsonb)
						ON CONFLICT ("user", node) DO UPDATE SET "data" = "subscriptions"."data" || jsonb_build_object(
							'updatedAt', EXCLUDED."data"->'updatedAt',
							'addChildNode', COALESCE($2::boolean, ("subscriptions"."data"->>'addChildNode')::boolean),
							'addNodeLink', COALESCE($3::boolean, ("subscriptions"."data"->>'addNodeLink')::boolean),
							'deleteNode', COALESCE($4::boolean, ("subscriptions"."data"->>'deleteNode')::boolean),
							'deleteNodeLink', COALESCE($5::boolean, ("subscriptions"."data"->>'deleteNodeLink')::boolean),
							'addNodeRevision', COALESCE($6::boolean, ("subscriptions"."data"->>'addNodeRevision')::boolean),
							'setNodeRating', COALESCE($7::boolean, ("subscriptions"."data"->>'setNodeRating')::boolean)
						)
						RETURNING "data"
					"#,
					&[&data, &addChildNode, &addNodeLink, &deleteNode, &deleteNodeLink, &addNodeRevision, &setNodeRating],
				)
				.await?;
			let saved_data: JSONValue = row.try_get(0)?;
			subscription = serde_json::from_value(saved_data)?;
		}

		Ok(AddSubscriptionResult {
			id: subscription.id.to_string(),
			node: subscription.node.to_string(),
			user: subscription.user.to_string(),
			addChildNode: subscription.addChildNode,
			addNodeLink: subscription.addNodeLink,
			deleteNode: subscription.deleteNode,
			deleteNodeLink: subscription.deleteNodeLink,
			addNodeRevision: subscription.addNodeRevision,
			setNodeRating: subscription.setNodeRating,
		})
	}
}

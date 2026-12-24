use futures_util::{Stream, TryFutureExt, stream};
use graphlink_rust::{AccessorContext, FilterInput, GQLError, SubError, get_db_entry, handle_generic_gql_collection_query, handle_generic_gql_doc_query};
use rust_shared::anyhow::Error;
use rust_shared::async_graphql;
use rust_shared::async_graphql::{Context, ID, InputObject, Object, OutputType, Schema, SimpleObject, Subscription};
use rust_shared::rust_macros::wrap_slow_macros;
use rust_shared::serde;
use rust_shared::serde::{Deserialize, Serialize};
use rust_shared::serde_json;
use rust_shared::serde_json::json;
use rust_shared::tokio_postgres::{Client, Row};
use rust_shared::utils::type_aliases::JSONValue;

use crate::gql_set_impl;
use crate::utils::db::generic_handlers::subscriptions::{GQLSet, handle_generic_gql_collection_subscription, handle_generic_gql_doc_subscription};

use super::commands::_command::{CanNullOrOmit, CanOmit};

pub async fn get_notification(ctx: &AccessorContext<'_>, id: &str) -> Result<Notification, Error> {
	get_db_entry(
		ctx,
		"notifications",
		&Some(json!({
			"id": {"equalTo": id}
		})),
	)
	.await
}

wrap_slow_macros! {

#[derive(SimpleObject, Clone, Serialize, Deserialize,Debug)]
pub struct Notification {
	pub id: ID,
	pub user: String,
	pub commandRun: String,
	pub readTime: Option<i64>,
}

#[derive(InputObject, Serialize, Deserialize,Debug, Clone)]
pub struct NotificationUpdateReadInput {
	pub readTime: Option<i64>,
}

gql_set_impl!(Notification);

#[derive(Default)] pub struct QueryShard_Notification;
#[Object] impl QueryShard_Notification {
	async fn notifications(&self, ctx: &Context<'_>, filter: Option<FilterInput>) -> Result<Vec<Notification>, GQLError> {
		handle_generic_gql_collection_query(ctx, "notifications", filter).await
	}
	async fn notification(&self, ctx: &Context<'_>, id: String) -> Result<Option<Notification>, GQLError> {
		handle_generic_gql_doc_query(ctx, "notifications", id).await
	}
}

#[derive(Default)] pub struct SubscriptionShard_Notification;
#[Subscription] impl SubscriptionShard_Notification {
	async fn notifications<'a>(&self, ctx: &'a Context<'_>, filter: Option<FilterInput>, cached_entry_hashes: Option<std::collections::HashMap<String, String>>) -> impl Stream<Item = Result<GQLSet_Notification, SubError>> + 'a + use<'a> {
		handle_generic_gql_collection_subscription::<Notification, GQLSet_Notification>(ctx, "notifications", filter, cached_entry_hashes, None).await
	}
	async fn notification<'a>(&self, ctx: &'a Context<'_>, id: String) -> impl Stream<Item = Result<Option<Notification>, SubError>> + 'a + use<'a> {
		handle_generic_gql_doc_subscription::<Notification>(ctx, "notifications", id).await
	}
}

}

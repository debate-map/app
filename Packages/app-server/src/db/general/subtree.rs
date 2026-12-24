use deadpool_postgres::{Client, Pool, Transaction};
use futures_util::{Future, Stream, StreamExt, TryFutureExt, TryStreamExt, stream};
use graphlink_rust::{AccessorContext, DataAnchor, DataAnchorFor1, FilterInput, GQLError, IndexMapAGQL, QueryFilter, SQLFragment, SubError, VecLenU32, get_app_state_from_gql_ctx, start_read_transaction, to_sub_err, try_get_user_jwt_data_from_gql_ctx};
use lazy_static::lazy_static;
use rust_shared::anyhow::{Context, Error, anyhow};
use rust_shared::async_graphql::{self, EmptySubscription, ID, InputObject, Object, OutputType, Schema, SimpleObject, Subscription, scalar};
use rust_shared::async_stream;
use rust_shared::indexmap::{IndexMap, IndexSet};
use rust_shared::itertools::Itertools;
use rust_shared::rust_macros::wrap_slow_macros;
use rust_shared::serde;
use rust_shared::serde::{Deserialize, Serialize};
use rust_shared::serde_json::json;
use rust_shared::tokio::sync::RwLock;
use rust_shared::tokio_postgres::{IsolationLevel, Row};
use rust_shared::utils::type_aliases::JSONValue;
use std::collections::{HashMap, HashSet, VecDeque};
use std::path::Path;
use std::rc::Rc;
use std::sync::Arc;
use std::{pin::Pin, task::Poll, time::Duration};
use tracing::warn;

use crate::db::_general::GenericMutation_Result;
use crate::db::commands::_command::NoExtras;
use crate::db::commands::clone_subtree::clone_subtree;
use crate::db::commands::delete_node::DeleteNodeInput;
use crate::db::commands::delete_node_link::DeleteNodeLinkInput;
use crate::db::commands::run_command_batch::{CommandEntry, RunCommandBatchInput, run_command_batch};
use crate::db::general::sign_in_::jwt_utils::get_user_info_from_gql_ctx;
use crate::db::medias::Media;
use crate::db::node_links::NodeLink;
use crate::db::node_phrasings::NodePhrasing;
use crate::db::node_revisions::NodeRevision;
use crate::db::node_tags::NodeTag;
use crate::db::nodes_::_node::Node;
use crate::db::terms::Term;
use crate::db::users::User;
use crate::utils::db::generic_handlers::subscriptions::{GQLSet, handle_generic_gql_collection_subscription, handle_generic_gql_doc_subscription};
use crate::utils::db::pg_row_to_json::postgres_row_to_struct;
use crate::utils::type_aliases::PGClientObject;

use super::subtree_collector::{get_node_subtree, get_node_subtree2, params};

wrap_slow_macros! {

// queries
// ==========

#[derive(SimpleObject, Clone, Serialize, Deserialize, Default)]
pub struct Subtree {
	pub terms: Vec<Term>,
	pub medias: Vec<Media>,
	pub nodes: Vec<Node>,
	pub nodeLinks: Vec<NodeLink>,
	pub nodeRevisions: Vec<NodeRevision>,
	pub nodePhrasings: Vec<NodePhrasing>,
	pub nodeTags: Vec<NodeTag>,
}
impl Subtree {
	pub fn get_all_ids(&self) -> HashSet<String> {
		let mut result = HashSet::<String>::new();
		for entry in &self.terms { result.insert(entry.id.to_string()); }
		for entry in &self.medias { result.insert(entry.id.to_string()); }
		for entry in &self.nodes { result.insert(entry.id.to_string()); }
		for entry in &self.nodeLinks { result.insert(entry.id.to_string()); }
		for entry in &self.nodeRevisions { result.insert(entry.id.to_string()); }
		for entry in &self.nodePhrasings { result.insert(entry.id.to_string()); }
		for entry in &self.nodeTags { result.insert(entry.id.to_string()); }
		result
	}
	pub fn sort_all_entries(&mut self) {
		// see here for reason sort_by_key isn't used: https://stackoverflow.com/a/47126516
		//self.terms.sort_by_key(|a| &a.id);
		self.terms.sort_by(|x, y| x.id.cmp(&y.id));
		self.medias.sort_by(|x, y| x.id.cmp(&y.id));
		self.nodes.sort_by(|x, y| x.id.cmp(&y.id));
		self.nodeLinks.sort_by(|x, y| x.id.cmp(&y.id));
		self.nodeRevisions.sort_by(|x, y| x.id.cmp(&y.id));
		self.nodePhrasings.sort_by(|x, y| x.id.cmp(&y.id));
		self.nodeTags.sort_by(|x, y| x.id.cmp(&y.id));
	}
}

#[derive(SimpleObject, Clone, Serialize, Deserialize)]
pub struct Descendant {
	id: String,
	link_id: Option<String>,
	distance: i32,
}
impl From<Row> for Descendant {
	fn from(row: Row) -> Self { postgres_row_to_struct(row).unwrap() }
}
#[derive(SimpleObject, Clone, Serialize, Deserialize)]
pub struct Ancestor {
	id: String,
	distance: i32,
}
impl From<Row> for Ancestor {
	fn from(row: Row) -> Self { postgres_row_to_struct(row).unwrap() }
}
#[derive(SimpleObject, Clone, Serialize, Deserialize)]
pub struct PathNodeFromDB {
	node_id: String,
	link_id: Option<String>,
}
impl From<Row> for PathNodeFromDB {
	fn from(row: Row) -> Self { postgres_row_to_struct(row).unwrap() }
}

#[derive(SimpleObject, Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
pub struct MapWithNodePaths {
	pub map_id: String,
	pub map_name: String,
	pub paths: Vec<String>,
	pub truncated: bool,
}

#[derive(SimpleObject, Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
pub struct NodeMapPathsResult {
	pub maps: Vec<MapWithNodePaths>,
}

#[derive(Default)]
pub struct QueryShard_General_Subtree;
#[Object]
impl QueryShard_General_Subtree {
	async fn subtree(&self, gql_ctx: &async_graphql::Context<'_>, root_node_id: String, max_depth: Option<usize>) -> Result<Subtree, GQLError> {
		let mut anchor = DataAnchorFor1::empty(); // holds pg-client
		let ctx = AccessorContext::new_read(&mut anchor, gql_ctx, false).await?;

		let subtree = get_node_subtree(&ctx, root_node_id, max_depth.unwrap_or(10000)).await?;
		Ok(subtree)
	}

	// temp
	async fn subtree2(&self, gql_ctx: &async_graphql::Context<'_>, root_node_id: String, max_depth: Option<usize>) -> Result<Subtree, GQLError> {
		let mut anchor = DataAnchorFor1::empty(); // holds pg-client
		let ctx = AccessorContext::new_read(&mut anchor, gql_ctx, false).await?;

		let subtree = get_node_subtree2(&ctx, root_node_id, max_depth.unwrap_or(10000)).await?;
		Ok(subtree)
	}

	// lower-level functions
	async fn descendants(&self, gql_ctx: &async_graphql::Context<'_>, root_node_id: String, max_depth: Option<usize>) -> Result<Vec<Descendant>, GQLError> {
		let mut anchor = DataAnchorFor1::empty(); // holds pg-client
		let ctx = AccessorContext::new_read(&mut anchor, gql_ctx, false).await?;
		let max_depth_i32 = max_depth.unwrap_or(10000) as i32;

		let rows: Vec<Row> = ctx.tx.query_raw(r#"SELECT * from descendants($1, $2)"#, params(&[&root_node_id, &max_depth_i32])).await?.try_collect().await?;
		let descendants: Vec<Descendant> = rows.into_iter().map(|a| a.into()).collect();
		Ok(descendants)
	}
	async fn ancestors(&self, gql_ctx: &async_graphql::Context<'_>, root_node_id: String, max_depth: Option<usize>) -> Result<Vec<Ancestor>, GQLError> {
		let mut anchor = DataAnchorFor1::empty(); // holds pg-client
		let ctx = AccessorContext::new_read(&mut anchor, gql_ctx, false).await?;
		let max_depth_i32 = max_depth.unwrap_or(10000) as i32;

		let rows: Vec<Row> = ctx.tx.query_raw(r#"SELECT * from ancestors($1, $2)"#, params(&[&root_node_id, &max_depth_i32])).await?.try_collect().await?;
		let ancestors: Vec<Ancestor> = rows.into_iter().map(|a| a.into()).collect();
		Ok(ancestors)
	}
	async fn shortestPath(&self, gql_ctx: &async_graphql::Context<'_>, start_node: String, end_node: String) -> Result<Vec<PathNodeFromDB>, GQLError> {
		let mut anchor = DataAnchorFor1::empty(); // holds pg-client
		let ctx = AccessorContext::new_read(&mut anchor, gql_ctx, false).await?;

		let rows: Vec<Row> = ctx.tx.query_raw(r#"SELECT * from shortest_path($1, $2)"#, params(&[&start_node, &end_node])).await?.try_collect().await?;
		let path_nodes: Vec<PathNodeFromDB> = rows.into_iter().map(|a| a.into()).collect();
		Ok(path_nodes)
	}

	async fn descendants2(&self, gql_ctx: &async_graphql::Context<'_>, root_node_id: String, max_depth: Option<usize>) -> Result<Vec<Descendant>, GQLError> {
		let mut anchor = DataAnchorFor1::empty(); // holds pg-client
		let ctx = AccessorContext::new_read(&mut anchor, gql_ctx, false).await?;
		let max_depth_i32 = max_depth.unwrap_or(10000) as i32;

		let rows: Vec<Row> = ctx.tx.query_raw(r#"SELECT * from descendants2($1, $2)"#, params(&[&root_node_id, &max_depth_i32])).await?.try_collect().await?;
		let descendants: Vec<Descendant> = rows.into_iter().map(|a| a.into()).collect();
		Ok(descendants)
	}

	async fn get_prepared_data_for_deleting_subtree(&self, gql_ctx: &async_graphql::Context<'_>, input: DeleteSubtreeInput) -> Result<PreparedDataForDeletingSubtree, GQLError> {
		let mut anchor = DataAnchorFor1::empty(); // holds pg-client
		let ctx = AccessorContext::new_read(&mut anchor, gql_ctx, false).await?;

		let actor = get_user_info_from_gql_ctx(gql_ctx, &ctx).await?;
		let (_subcommands, prepared_data) = get_prepared_data_for_deleting_subtree(&ctx, &actor, input, NoExtras::default()).await?;
		Ok(prepared_data)
	}

	async fn node_map_paths(&self, gql_ctx: &async_graphql::Context<'_>, node_id: String, max_depth: Option<i32>, max_paths_per_map: Option<i32>) -> Result<NodeMapPathsResult, GQLError> {
		let mut anchor = DataAnchorFor1::empty();
		let db_pool = &get_app_state_from_gql_ctx(gql_ctx).db_pool;
		let user = try_get_user_jwt_data_from_gql_ctx(gql_ctx).await?;
		let ctx = AccessorContext::new_read_base(&mut anchor, Some(gql_ctx), db_pool, user, false, IsolationLevel::ReadCommitted).await?;

		let max_depth_clamped = max_depth.unwrap_or(DEFAULT_NODE_MAP_PATHS_MAX_DEPTH).clamp(1, MAX_NODE_MAP_PATHS_DEPTH) as usize;
		let max_paths_clamped = max_paths_per_map.unwrap_or(DEFAULT_NODE_MAP_PATHS_PER_MAP).clamp(1, MAX_NODE_MAP_PATHS_PER_MAP) as usize;
		let result = get_node_map_paths(&ctx, &node_id, max_depth_clamped, max_paths_clamped).await?;
		Ok(result)
	}
}

// mutations
// ==========

#[derive(Default)] pub struct MutationShard_General_Subtree;
#[Object] impl MutationShard_General_Subtree {
	async fn cloneSubtree(&self, gql_ctx: &async_graphql::Context<'_>, payload: JSONValue) -> Result<GenericMutation_Result, GQLError> {
		let result = clone_subtree(gql_ctx, payload).await?;
		Ok(result)
	}
}

// subscriptions
// ==========

#[derive(Default)] pub struct SubscriptionShared_General_Subtree;
#[Subscription] impl SubscriptionShared_General_Subtree {
	async fn delete_subtree<'a>(&self, gql_ctx: &'a async_graphql::Context<'a>, input: DeleteSubtreeInput) -> impl Stream<Item = Result<DeleteSubtreeResult, SubError>> + 'a + use<'a> {
		async_stream::stream! {
			let mut anchor = DataAnchorFor1::empty(); // holds pg-client
			let ctx = AccessorContext::new_write_advanced(&mut anchor, gql_ctx, false, Some(false)).await.map_err(to_sub_err)?;
			let actor = get_user_info_from_gql_ctx(gql_ctx, &ctx).await.map_err(to_sub_err)?;

			let (subcommands, _prepared_data) = get_prepared_data_for_deleting_subtree(&ctx, &actor, input.clone(), NoExtras::default()).await.map_err(to_sub_err)?;
			let subcommand_count = subcommands.len_u32();

			let mut last_subcommand_results: Vec<JSONValue> = Vec::new();
			{
				let batch_input = RunCommandBatchInput { commands: subcommands };
				let mut stream = Box::pin(run_command_batch(&ctx, &actor, false, batch_input, NoExtras::default()).await);
				while let Some(batch_result_so_far) = stream.next().await {
					let batch_result_so_far = batch_result_so_far?;
					last_subcommand_results = batch_result_so_far.results.clone();
					let subtree_delete_result_so_far = DeleteSubtreeResult { subcommand_count: subcommand_count, subcommand_results: last_subcommand_results.clone(), committed: false };
					yield Ok(subtree_delete_result_so_far);
				}
			}

			ctx.tx.commit().await.map_err(to_sub_err)?;
			tracing::info!("Command-batch execution completed. @CommandCount:{}", subcommand_count);
			yield Ok(DeleteSubtreeResult { subcommand_count: subcommand_count, subcommand_results: last_subcommand_results, committed: true });
		}
	}
}

#[derive(SimpleObject)]
struct PreparedDataForDeletingSubtree {
	// commented; including this in the result structure requires SimpleObject on CommandEntry, *and all downstream input structs*
	//subcommands: Vec<CommandEntry>,
	subcommand_count: u32,
	nodes_to_unlink_ids: Vec<String>,
	nodes_to_delete_ids: Vec<String>,
	nodes_to_delete_access_policies: IndexMapAGQL<String, u32>,
	nodes_to_delete_creator_ids: IndexMapAGQL<String, u32>,
	nodes_to_delete_creation_times: Vec<i64>,
}

#[derive(InputObject, Deserialize, Serialize, Clone)]
pub struct DeleteSubtreeInput {
	pub map_id: Option<String>,
	pub root_node_id: String,
	pub max_depth: i32,
}

#[derive(SimpleObject, Debug, Serialize)]
pub struct DeleteSubtreeResult {
	pub subcommand_count: u32,
	pub subcommand_results: Vec<JSONValue>,
	pub committed: bool,
}

}

#[rustfmt::skip]
async fn get_prepared_data_for_deleting_subtree(ctx: &AccessorContext<'_>, _actor: &User, input: DeleteSubtreeInput, _extras: NoExtras) -> Result<(Vec<CommandEntry>, PreparedDataForDeletingSubtree), Error> {
	let DeleteSubtreeInput { map_id: _mapID, root_node_id: rootNodeID, max_depth: maxDepth } = input;

	let mut subcommands = Vec::<CommandEntry>::new();
	let mut links_to_unlink = IndexSet::<String>::new();
	// collections that'll be inserted into the prepared-data structure
	let mut nodes_to_unlink_ids = IndexSet::<String>::new();
	let mut nodes_to_delete_ids = IndexSet::<String>::new();
	let mut nodes_to_delete_access_policies = IndexMap::<String, u32>::new();
	let mut nodes_to_delete_creator_ids = IndexMap::<String, u32>::new();
	let mut nodes_to_delete_creation_times = Vec::<i64>::new(); // vec used; if someone nodes have identical creation-times, add each entry separately

    let mut rows: Vec<Row> = ctx.tx.query_raw(r#"
        SELECT
            d.id, d.link_id, d.distance, d.single_parent_ancestry,
            n."accessPolicy", n.creator, n."createdAt"
        FROM
            descendants_with_ancestry_attributes($1, $2, $3) d
            LEFT JOIN nodes n ON (d.id = n.id)
    "#, params(&[&rootNodeID, &maxDepth, &false])).await?.try_collect().await?;
    // reverse the results, so we get the deepest nodes first
    rows.reverse();

	//let rows_by_node_id: IndexMap<String, Vec<Row>> = rows.into_iter().group_by(|row| row.get(0)).into_iter().map(|(k, g)| (k, g.collect_vec())).collect();
	//for (node_id, rows) in rows_by_node_id {

	// each row represents a discovered node-link within the subtree being deleted
	for row in rows {
		let node_id: String = row.get(0);
		let link_id = row.get(1);
		//let distance: i32 = row.get(2);
		let single_parent_ancestry: bool = row.get(3);
		let access_policy: String = row.get(4);
		let creator_id: String = row.get(5);
		let creation_time: i64 = row.get(6);

		// if this link is the only place the child exists, mark the child for deletion
		if single_parent_ancestry {
			nodes_to_delete_ids.insert(node_id.to_string());
			*nodes_to_delete_access_policies.entry(access_policy).or_insert(0) += 1;
			*nodes_to_delete_creator_ids.entry(creator_id).or_insert(0) += 1;
			nodes_to_delete_creation_times.push(creation_time);
		}
		// else, mark the child for mere unlinking
		else {
			if let Some(link_id) = link_id {
				nodes_to_unlink_ids.insert(node_id.to_string());
				links_to_unlink.insert(link_id);
			} else {
				// if link_id is null, then this was the subtree's root-node; the fact that we're here means it had more than one parent/parent-link, which is not ideal so log a warning
				warn!("Delete-subtree was called on a tree whose root-node ({}) had more than one parent. Deletion of subtree root was skipped.", node_id);
			}
		}
	}

	for link_id in links_to_unlink.iter() {
		let command = CommandEntry { deleteNodeLink: Some(DeleteNodeLinkInput { mapID: None, id: link_id.clone(), incrementEdits: Some(false) }), ..Default::default() };
		subcommands.push(command);
	}

	for node_id in nodes_to_delete_ids.iter() {
		let command = CommandEntry { deleteNode: Some(DeleteNodeInput { mapID: None, nodeID: node_id.clone(), incrementEdits: Some(false) }), ..Default::default() };
		subcommands.push(command);
	}

	let subcommand_count = subcommands.len_u32();
	Ok((subcommands, PreparedDataForDeletingSubtree {
		subcommand_count,
		nodes_to_unlink_ids: nodes_to_unlink_ids.into_iter().collect(),
		nodes_to_delete_ids: nodes_to_delete_ids.into_iter().collect(),
		nodes_to_delete_access_policies: IndexMapAGQL(nodes_to_delete_access_policies),
		nodes_to_delete_creator_ids: IndexMapAGQL(nodes_to_delete_creator_ids),
		nodes_to_delete_creation_times,
	}))
}

const DEFAULT_NODE_MAP_PATHS_MAX_DEPTH: i32 = 100;
const MAX_NODE_MAP_PATHS_DEPTH: i32 = 100;
const DEFAULT_NODE_MAP_PATHS_PER_MAP: i32 = 20;
const MAX_NODE_MAP_PATHS_PER_MAP: i32 = 50;
const MAX_NODE_MAP_PATHS_ANCESTORS: i64 = 20_000;
const MAX_NODE_MAP_PATHS_STATES_PER_MAP: usize = 10_000;
const MAX_NODE_MAP_PATHS_TOTAL_STATES: usize = 50_000;

const NODE_MAP_PATHS_SQL: &str = r#"
	WITH RECURSIVE anc(id) AS (
		SELECT n.id
		FROM app.nodes n
		WHERE n.id = $1
		UNION
		SELECT nl.parent
		FROM anc a
		JOIN app."nodeLinks" nl ON nl.child = a.id
		JOIN app.nodes p ON p.id = nl.parent
	),
	anc_ids AS (
		SELECT id FROM anc LIMIT $2
	)
	SELECT kind, col1, col2, col3 FROM (
		SELECT DISTINCT
			'edge'::text AS kind,
			nl.parent AS col1,
			nl.child AS col2,
			''::text AS col3
		FROM app."nodeLinks" nl
		JOIN anc_ids p ON p.id = nl.parent
		JOIN anc_ids c ON c.id = nl.child
	) edges
	UNION ALL
	SELECT
		'map'::text AS kind,
		m.id AS col1,
		m.name AS col2,
		m."rootNode" AS col3
	FROM app.maps m
	JOIN anc_ids a ON a.id = m."rootNode"
"#;

async fn get_node_map_paths(ctx: &AccessorContext<'_>, node_id: &str, max_depth: usize, max_paths_per_map: usize) -> Result<NodeMapPathsResult, Error> {
	let max_depth_safe = max_depth.clamp(1, MAX_NODE_MAP_PATHS_DEPTH as usize);
	let max_paths_safe = max_paths_per_map.clamp(1, MAX_NODE_MAP_PATHS_PER_MAP as usize);
	let rows: Vec<Row> = ctx.tx.query_raw(NODE_MAP_PATHS_SQL, params(&[&node_id, &MAX_NODE_MAP_PATHS_ANCESTORS])).await?.try_collect().await?;

	let mut edges: Vec<(String, String)> = Vec::new();
	let mut maps: Vec<(String, String, String)> = Vec::new();
	for row in rows {
		let kind: String = row.try_get(0)?;
		let col1: String = row.try_get(1)?;
		let col2: String = row.try_get(2)?;
		let col3: String = row.try_get(3)?;
		if kind == "edge" {
			edges.push((col1, col2));
		} else if kind == "map" {
			maps.push((col1, col2, col3));
		}
	}

	Ok(build_node_map_paths(node_id, &edges, &maps, max_depth_safe, max_paths_safe, MAX_NODE_MAP_PATHS_STATES_PER_MAP, MAX_NODE_MAP_PATHS_TOTAL_STATES))
}

struct BfsState<'a> {
	node: &'a str,
	parent: Option<usize>,
	depth: usize,
}

fn compute_min_dist_to_target<'a>(target_node_id: &'a str, stop_at_root: Option<&'a str>, parents_by_child: &HashMap<&'a str, Vec<&'a str>>) -> HashMap<&'a str, usize> {
	let mut dist: HashMap<&'a str, usize> = HashMap::new();
	let mut rev_queue: VecDeque<&'a str> = VecDeque::new();
	dist.insert(target_node_id, 0);
	rev_queue.push_back(target_node_id);

	while let Some(curr) = rev_queue.pop_front() {
		// When computing distances for a specific map root that has incoming edges (cycles or nested maps),
		// do not expand past `root` so nodes that can only reach `target` by looping back through `root` are excluded.
		if stop_at_root == Some(curr) {
			continue;
		}
		let curr_dist = dist[curr];
		if let Some(parents) = parents_by_child.get(curr) {
			for &parent in parents {
				if !dist.contains_key(parent) {
					dist.insert(parent, curr_dist + 1);
					rev_queue.push_back(parent);
				}
			}
		}
	}
	dist
}

fn state_contains_node(states: &[BfsState<'_>], mut state_idx: usize, needle: &str) -> bool {
	loop {
		let Some(state) = states.get(state_idx) else {
			return false;
		};
		if state.node == needle {
			return true;
		}
		match state.parent {
			Some(p) => state_idx = p,
			None => return false,
		}
	}
}

fn reconstruct_path(states: &[BfsState<'_>], mut state_idx: usize) -> String {
	let mut parts: Vec<&str> = Vec::new();
	loop {
		let Some(state) = states.get(state_idx) else {
			break;
		};
		parts.push(state.node);
		match state.parent {
			Some(p) => state_idx = p,
			None => break,
		}
	}
	parts.reverse();
	parts.join("/")
}

fn build_node_map_paths(target_node_id: &str, edges: &[(String, String)], maps: &[(String, String, String)], max_depth: usize, max_paths_per_map: usize, max_states_per_map: usize, max_total_states: usize) -> NodeMapPathsResult {
	let mut children_sets: HashMap<&str, HashSet<&str>> = HashMap::new();
	let mut parents_by_child: HashMap<&str, Vec<&str>> = HashMap::new();
	for (parent, child) in edges {
		if children_sets.entry(parent.as_str()).or_default().insert(child.as_str()) {
			parents_by_child.entry(child.as_str()).or_default().push(parent.as_str());
		}
	}

	let mut children_by_parent: HashMap<&str, Vec<&str>> = HashMap::with_capacity(children_sets.len());
	for (parent, children) in children_sets {
		let mut sorted_children: Vec<&str> = children.into_iter().collect();
		sorted_children.sort_unstable();
		children_by_parent.insert(parent, sorted_children);
	}

	// Global shortest distances to target (reused directly for roots without incoming edges).
	let global_min_dist = compute_min_dist_to_target(target_node_id, None, &parents_by_child);

	let mut sorted_maps: Vec<(&(String, String, String), String)> = maps.iter().map(|m| (m, m.1.to_lowercase())).collect();
	sorted_maps.sort_by(|a, b| a.1.cmp(&b.1).then_with(|| a.0.0.cmp(&b.0.0)));

	let mut global_states_used: usize = 0;
	let mut result_maps: Vec<MapWithNodePaths> = Vec::new();

	for ((map_id, map_name, root_node_id), _) in sorted_maps {
		if !global_min_dist.contains_key(root_node_id.as_str()) {
			continue;
		}

		// If the map root has incoming edges (nested map or cycle), compute root-scoped distances so dead-end cycle nodes
		// that can only reach target by re-entering `root_node_id` are excluded.
		let per_map_min_dist;
		let min_dist = if parents_by_child.contains_key(root_node_id.as_str()) {
			per_map_min_dist = compute_min_dist_to_target(target_node_id, Some(root_node_id.as_str()), &parents_by_child);
			&per_map_min_dist
		} else {
			&global_min_dist
		};

		let Some(&root_min_dist) = min_dist.get(root_node_id.as_str()) else {
			continue;
		};
		if root_min_dist > max_depth || global_states_used >= max_total_states {
			result_maps.push(MapWithNodePaths { map_id: map_id.clone(), map_name: map_name.clone(), paths: vec![], truncated: true });
			continue;
		}

		let mut paths: Vec<String> = Vec::new();
		let mut truncated = false;
		let mut states: Vec<BfsState<'_>> = vec![BfsState { node: root_node_id.as_str(), parent: None, depth: 0 }];
		global_states_used += 1;
		let mut queue: VecDeque<usize> = VecDeque::from([0]);

		let mut hit_budget = false;
		while let Some(state_idx) = queue.pop_front() {
			let Some(state) = states.get(state_idx) else {
				continue;
			};
			let curr = state.node;
			let depth = state.depth;

			if curr == target_node_id {
				if paths.len() < max_paths_per_map {
					paths.push(reconstruct_path(&states, state_idx));
				} else {
					truncated = true;
					break;
				}
				continue;
			}

			if let Some(children) = children_by_parent.get(curr) {
				for &child in children {
					let Some(&rem_dist) = min_dist.get(child) else {
						continue;
					};
					// Only emit simple paths (protects against cycles in graph data).
					if state_contains_node(&states, state_idx, child) {
						continue;
					}
					let next_depth = depth + 1;
					if next_depth + rem_dist > max_depth {
						truncated = true;
						continue;
					}
					if states.len() >= max_states_per_map || global_states_used >= max_total_states {
						truncated = true;
						hit_budget = true;
						break;
					}
					let next_idx = states.len();
					states.push(BfsState { node: child, parent: Some(state_idx), depth: next_depth });
					global_states_used += 1;
					queue.push_back(next_idx);
				}
			}
			if hit_budget {
				break;
			}
		}

		if !paths.is_empty() || truncated {
			result_maps.push(MapWithNodePaths { map_id: map_id.clone(), map_name: map_name.clone(), paths, truncated });
		}
	}

	NodeMapPathsResult { maps: result_maps }
}

#[cfg(test)]
mod tests {
	use super::*;

	fn e(p: &str, c: &str) -> (String, String) {
		(p.to_owned(), c.to_owned())
	}
	fn m(id: &str, name: &str, root: &str) -> (String, String, String) {
		(id.to_owned(), name.to_owned(), root.to_owned())
	}

	#[test]
	fn finds_multiple_maps_via_shared_ancestor() {
		// target `T` has a single parent `S`, which is linked into both Map A (`R1`) and Map B (`R2`).
		let edges = vec![e("R1", "A"), e("A", "S"), e("R2", "S"), e("S", "T")];
		let maps = vec![m("m2", "Beta Map", "R2"), m("m1", "Alpha Map", "R1")];
		let res = build_node_map_paths("T", &edges, &maps, 100, 20, 10_000, 50_000);
		assert_eq!(res.maps.len(), 2);
		assert_eq!(res.maps[0], MapWithNodePaths { map_id: "m1".to_owned(), map_name: "Alpha Map".to_owned(), paths: vec!["R1/A/S/T".to_owned()], truncated: false });
		assert_eq!(res.maps[1], MapWithNodePaths { map_id: "m2".to_owned(), map_name: "Beta Map".to_owned(), paths: vec!["R2/S/T".to_owned()], truncated: false });
	}

	#[test]
	fn handles_diamond_paths_and_cycles_without_false_truncation() {
		// Diamond `R -> {A, B} -> C -> T` plus a cycle `C -> A` and `T -> R`
		let edges = vec![e("R", "A"), e("R", "B"), e("A", "C"), e("B", "C"), e("C", "T"), e("C", "A"), e("T", "R")];
		let maps = vec![m("m1", "Diamond", "R")];
		let res = build_node_map_paths("T", &edges, &maps, 100, 20, 10_000, 50_000);
		assert_eq!(res.maps.len(), 1);
		assert_eq!(res.maps[0].paths, vec!["R/A/C/T".to_owned(), "R/B/C/T".to_owned()]);
		assert!(!res.maps[0].truncated);

		// Cycle feeding back into root (`B -> C -> R`) at exact `max_depth = 2` must NOT falsely flag truncated=true
		let cycle_edges = vec![e("R", "T"), e("R", "B"), e("B", "T"), e("B", "C"), e("C", "R")];
		let cycle_res = build_node_map_paths("T", &cycle_edges, &maps, 2, 20, 10_000, 50_000);
		assert_eq!(cycle_res.maps[0].paths, vec!["R/T".to_owned(), "R/B/T".to_owned()]);
		assert!(!cycle_res.maps[0].truncated);
	}

	#[test]
	fn handles_nested_maps_and_root_target() {
		// Outer map `M_out` root `R_out` contains inner map `M_in` root `R_in`, which contains `T`.
		let edges = vec![e("R_out", "R_in"), e("R_in", "T")];
		let maps = vec![m("m_out", "Outer", "R_out"), m("m_in", "Inner", "R_in")];
		let res = build_node_map_paths("T", &edges, &maps, 100, 20, 10_000, 50_000);
		assert_eq!(res.maps.len(), 2);
		assert_eq!(res.maps[0].paths, vec!["R_in/T".to_owned()]);
		assert_eq!(res.maps[1].paths, vec!["R_out/R_in/T".to_owned()]);

		// Target is itself a map root
		let root_res = build_node_map_paths("R_in", &edges, &maps, 100, 20, 10_000, 50_000);
		assert_eq!(root_res.maps[0].paths, vec!["R_in".to_owned()]);
		assert_eq!(root_res.maps[1].paths, vec!["R_out/R_in".to_owned()]);
	}

	#[test]
	fn enforces_exact_truncation_budgets_and_ignores_unreachable_maps() {
		let edges = vec![e("R", "A"), e("R", "B"), e("R", "C"), e("A", "T"), e("B", "T"), e("C", "T"), e("R_other", "X")];
		let maps = vec![m("m1", "ManyPaths", "R"), m("m_unreach", "Unrelated", "R_other")];

		// Exact boundary (3 paths with limit 3 -> not truncated)
		let exact = build_node_map_paths("T", &edges, &maps, 100, 3, 10_000, 50_000);
		assert_eq!(exact.maps.len(), 1);
		assert_eq!(exact.maps[0].paths.len(), 3);
		assert!(!exact.maps[0].truncated);

		// Truncated (3 paths with limit 2 -> truncated = true, 2 paths returned)
		let capped = build_node_map_paths("T", &edges, &maps, 100, 2, 10_000, 50_000);
		assert_eq!(capped.maps.len(), 1);
		assert_eq!(capped.maps[0].paths.len(), 2);
		assert!(capped.maps[0].truncated);

		// Max depth too shallow (distance 2 with max_depth 1 -> truncated = true, 0 paths)
		let shallow = build_node_map_paths("T", &edges, &maps, 1, 20, 10_000, 50_000);
		assert_eq!(shallow.maps.len(), 1);
		assert!(shallow.maps[0].paths.is_empty());
		assert!(shallow.maps[0].truncated);

		// Tight per-map & global state budget still terminates cleanly and reports affected maps as truncated
		let budgeted = build_node_map_paths("T", &edges, &maps, 100, 20, 2, 2);
		assert_eq!(budgeted.maps.len(), 1);
		assert!(budgeted.maps[0].truncated);
	}
}

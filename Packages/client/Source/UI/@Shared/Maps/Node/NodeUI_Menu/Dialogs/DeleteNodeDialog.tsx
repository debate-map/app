import {gql} from "@apollo/client";
import {DMap, GetNodeDisplayText, GetNodeL2, GetNodeL3, GetNodeLinks, NodeL3} from "dm_common";
import {observer_mgl} from "mobx-graphlink";
import React, {useEffect, useState} from "react";
import {Button, Column, Row, Text} from "react-vcomponents";
import {BoxController, ShowMessageBox} from "react-vmessagebox";
import {ACTNodeSelect} from "Store/main/maps/mapViews/$mapView.js";
import {JumpToNode} from "UI/@Shared/NavBar/SearchPanel.js";
import {RunCommand_DeleteNode} from "Utils/DB/Command.js";
import {apolloClient} from "Utils/LibIntegrations/Apollo.js";
import {liveSkin} from "Utils/Styles/SkinManager.js";
import {GetURLForMapNodePath} from "Utils/URL/URLs.js";

const NODE_MAP_PATHS_QUERY = gql`
	query($nodeId: String!) {
		nodeMapPaths(nodeId: $nodeId) {
			maps {
				mapId
				mapName
				paths
				truncated
			}
		}
	}
`;

export type MapWithNodePaths = {
	mapId: string,
	mapName: string,
	paths: string[],
	truncated: boolean,
};

type NodeMapPathsQueryResult = {
	nodeMapPaths: {
		maps: MapWithNodePaths[],
	},
};

export function ShowDeleteNodeDialog(map: DMap|n, node: NodeL3, path: string, nodeText: string, commentCount: number) {
	const controller = ShowMessageBox({
		title: `Delete "${nodeText}"`,
		cancelButton: true,
		okOnEnterKey: false,
		cancelOnEscapeKey: true,
		message: ()=><DeleteNodeDialogUI map={map} node={node} path={path} nodeText={nodeText} commentCount={commentCount} controller={controller}/>,
		onOK: async()=>{
			await RunCommand_DeleteNode({mapID: map?.id, nodeID: node.id});
		},
	});
	return controller;
}

type DeleteNodeDialogUI_Props = {
	map: DMap|n,
	node: NodeL3,
	path: string,
	nodeText: string,
	commentCount: number,
	controller: BoxController,
};

export const DeleteNodeDialogUI = observer_mgl((props: DeleteNodeDialogUI_Props)=>{
	const {map, node, path, nodeText, commentCount, controller} = props;
	const currentMapID = map?.id ?? null;

	const parentLinks = GetNodeLinks.CatchBail(null, null, node.id);
	const parentLinkStr =
		parentLinks == null || parentLinks.length == 0 ? "" :
		parentLinks.length == 1 ? ", and its link with 1 parent" :
		`, and its links with ${parentLinks.length} parents`;

	const [loading, setLoading] = useState(true);
	const [errorMsg, setErrorMsg] = useState<string|n>(null);
	const [maps, setMaps] = useState<MapWithNodePaths[]>([]);
	const [expandedMapIDs, setExpandedMapIDs] = useState<Record<string, boolean>>({});

	useEffect(()=>{
		let cancelled = false;
		setLoading(true);
		setErrorMsg(null);
		setMaps([]);
		setExpandedMapIDs({});

		apolloClient.query<NodeMapPathsQueryResult>({
			query: NODE_MAP_PATHS_QUERY,
			variables: {nodeId: node.id},
			fetchPolicy: "no-cache",
			errorPolicy: "none",
		}).then(res=>{
			if (cancelled) return;
			if (res.error) throw res.error;
			if (res.data?.nodeMapPaths == null) throw new Error("Empty response from server.");
			const fetchedMaps = res.data.nodeMapPaths.maps.slice();
			// Show the current map first, preserving deterministic backend order for all other maps.
			fetchedMaps.sort((a, b)=>{
				const aIsCurrent = a.mapId == currentMapID ? 0 : 1;
				const bIsCurrent = b.mapId == currentMapID ? 0 : 1;
				return aIsCurrent - bIsCurrent;
			});
			setMaps(fetchedMaps);
			setLoading(false);
		}).catch(err=>{
			if (cancelled) return;
			setErrorMsg(err instanceof Error ? err.message : String(err));
			setLoading(false);
		});

		return ()=>{
			cancelled = true;
		};
	}, [node.id, currentMapID]);

	const toggleMapExpanded = (mapId: string)=>{
		setExpandedMapIDs(prev=>({...prev, [mapId]: !prev[mapId]}));
	};

	// DMSkin/SLSkin render modals on a light surface (dark TextColor) even when the map canvas is dark.
	const textChroma = liveSkin.TextColor();
	const lightModal = textChroma.luminance() < .5;
	const textColor = textChroma.css();
	const borderColor = lightModal ? "rgba(0,0,0,.18)" : "rgba(255,255,255,.18)";
	const cardBorderColor = lightModal ? "rgba(0,0,0,.16)" : "rgba(255,255,255,.14)";
	const dividerColor = lightModal ? "rgba(0,0,0,.12)" : "rgba(255,255,255,.12)";
	const panelBg = lightModal ? "rgba(0,0,0,.06)" : "rgba(0,0,0,.22)";
	const cardBg = lightModal ? "rgba(255,255,255,.68)" : "rgba(255,255,255,.06)";
	const warnBg = lightModal ? "rgba(217,119,6,.16)" : "rgba(255,165,0,.16)";
	const warnBorder = lightModal ? "rgba(180,83,9,.55)" : "rgba(255,165,0,.5)";
	const warnTextColor = lightModal ? "rgb(132,52,6)" : "rgba(255,195,110,.98)";
	const badgeBg = lightModal ? "rgba(37,99,235,.14)" : "rgba(100,180,255,.18)";
	const badgeBorder = lightModal ? "rgba(37,99,235,.4)" : "rgba(100,180,255,.4)";

	const totalPaths = maps.reduce((sum, m)=>sum + m.paths.length, 0);
	const anyTruncated = maps.some(m=>m.truncated);
	const hasOtherMaps = currentMapID != null && maps.some(m=>m.mapId != currentMapID);
	const hasMultipleMaps = maps.length > 1;
	const hasMultiplePaths = totalPaths > 1 || anyTruncated;
	const showImpactWarning = !loading && errorMsg == null && (hasMultipleMaps || hasOtherMaps || hasMultiplePaths);
	const pathsSuffix =
		totalPaths > 0 && hasMultiplePaths ? ` across ${totalPaths}${anyTruncated ? "+" : ""} paths` :
		anyTruncated ? " across deep paths" :
		"";

	return (
		<Column style={{width: 560, maxWidth: "85vw", gap: 8, color: textColor}}>
			<Text style={{whiteSpace: "normal", lineHeight: 1.4, wordBreak: "break-word"}}>
				{`Delete the node "${nodeText}"${parentLinkStr}?`}
			</Text>
			{commentCount > 0 && (
				<Text style={{fontSize: 12, opacity: .8, whiteSpace: "normal"}}>
					{`This will also delete ${commentCount} comment ${commentCount == 1 ? "child" : "children"}.`}
				</Text>
			)}

			<Column mt={4} style={{
				border: `1px solid ${borderColor}`,
				borderRadius: 5,
				background: panelBg,
				padding: "8px 10px",
				gap: 6,
			}}>
				{loading && (
					<Text style={{fontSize: 12, opacity: .75}}>Checking which maps contain this node...</Text>
				)}

				{!loading && errorMsg != null && (
					<Text style={{fontSize: 12, color: warnTextColor, whiteSpace: "normal", wordBreak: "break-word"}}>
						{`Could not load affected maps (${errorMsg}). You can still proceed with deletion.`}
					</Text>
				)}

				{!loading && errorMsg == null && maps.length == 0 && (
					<Text style={{fontSize: 12, opacity: .75, whiteSpace: "normal"}}>
						This node is not currently reachable from any accessible map root.
					</Text>
				)}

				{!loading && errorMsg == null && maps.length > 0 && (
					<>
						{showImpactWarning ? (
							<Row style={{
								padding: "6px 8px",
								borderRadius: 4,
								background: warnBg,
								border: `1px solid ${warnBorder}`,
								color: warnTextColor,
								fontSize: 12,
								lineHeight: 1.35,
								whiteSpace: "normal",
							}}>
								{`Warning: Deleting this node will affect ${maps.length} ${maps.length == 1 ? "map" : "maps"}${hasOtherMaps ? " (including maps other than this one)" : ""}${pathsSuffix}. Click a map to inspect its path.`}
							</Row>
						) : (
							<Text style={{fontSize: 12, opacity: .85}}>
								{`Affected map (${maps.length}) — click to view path:`}
							</Text>
						)}

						<Column style={{maxHeight: 260, overflowY: "auto", gap: 4}}>
							{maps.map(m=>{
								const isCurrent = m.mapId == currentMapID;
								const isExpanded = !!expandedMapIDs[m.mapId];
								const pathCountLabel =
									m.paths.length == 0 && m.truncated ? "depth limit" :
									`${m.paths.length}${m.truncated ? "+" : ""} ${m.paths.length == 1 && !m.truncated ? "path" : "paths"}`;

								return (
									<Column key={m.mapId} style={{
										border: `1px solid ${cardBorderColor}`,
										borderRadius: 4,
										background: cardBg,
									}}>
										<Row
											center
											role="button"
											tabIndex={0}
											aria-expanded={isExpanded}
											style={{
												padding: "5px 8px",
												cursor: "pointer",
												userSelect: "none",
												gap: 6,
											}}
											onClick={()=>toggleMapExpanded(m.mapId)}
											onKeyDown={e=>{
												if (e.key == "Enter" || e.key == " ") {
													e.preventDefault();
													toggleMapExpanded(m.mapId);
												}
											}}
										>
											<Text style={{fontSize: 11, width: 12, opacity: .8}}>{isExpanded ? "▼" : "▶"}</Text>
											<Text style={{display: "block", minWidth: 0, fontWeight: "bold", fontSize: 13, flex: 1, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap"}} title={m.mapName}>
												{m.mapName}
											</Text>
											{isCurrent && (
												<Text style={{
													fontSize: 11,
													padding: "1px 5px",
													borderRadius: 3,
													background: badgeBg,
													border: `1px solid ${badgeBorder}`,
													whiteSpace: "nowrap",
												}}>
													current map
												</Text>
											)}
											<Text style={{fontSize: 11, opacity: .75, whiteSpace: "nowrap"}}>{pathCountLabel}</Text>
										</Row>

										{isExpanded && (
											<Column style={{
												borderTop: `1px solid ${dividerColor}`,
												padding: "6px 8px 6px 20px",
												gap: 5,
											}}>
												{m.paths.map(nodePath=>(
													<NodePathRow
														key={nodePath}
														mapID={m.mapId}
														mapName={m.mapName}
														nodePath={nodePath}
														isCurrentMap={isCurrent}
														isCurrentLocation={isCurrent && nodePath == path}
														onJump={()=>{
															controller.Close();
															JumpToNode(m.mapId, nodePath);
															ACTNodeSelect(m.mapId, nodePath);
														}}
													/>
												))}
												{m.truncated && (
													<Text style={{fontSize: 11, opacity: .7, fontStyle: "italic"}}>
														{m.paths.length > 0
															? `Showing first ${m.paths.length} paths (more paths exist beyond the limit).`
															: "Path exceeds depth limit."}
													</Text>
												)}
											</Column>
										)}
									</Column>
								);
							})}
						</Column>
					</>
				)}
			</Column>
		</Column>
	);
});

type NodePathRow_Props = {
	mapID: string,
	mapName: string,
	nodePath: string,
	isCurrentMap: boolean,
	isCurrentLocation: boolean,
	onJump: ()=>void,
};

const NodePathRow = observer_mgl((props: NodePathRow_Props)=>{
	const {mapID, mapName, nodePath, isCurrentMap, isCurrentLocation, onJump} = props;
	const nodeIDs = nodePath.split("/");
	const fullTitles = nodeIDs.map((id, i)=>{
		const subPath = nodeIDs.slice(0, i + 1).join("/");
		const nodeL3 = GetNodeL3.CatchBail(null, subPath);
		const nodeForText = nodeL3 ?? GetNodeL2.CatchBail(null, id);
		return nodeForText ? GetNodeDisplayText.CatchBail("...", nodeForText, nodeL3 ? subPath : null) : "...";
	});
	const pathDisplay = fullTitles.map(t=>(t.length > 36 ? `${t.slice(0, 36)}...` : t)).join(" → ");
	const fullTitle = fullTitles.join(" → ");
	const url = GetURLForMapNodePath(mapID, mapName, nodePath);
	const linkColor = liveSkin.TextColor();

	return (
		<Row center style={{gap: 6, alignItems: "flex-start"}}>
			<a
				href={url}
				target="_blank"
				rel="noopener noreferrer"
				title={`Open path in new tab: ${fullTitle}`}
				style={{
					flex: 1,
					fontSize: 12,
					lineHeight: 1.35,
					color: linkColor.css(),
					textDecoration: `underline ${linkColor.alpha(.45).css()}`,
					whiteSpace: "normal",
					wordBreak: "break-word",
				}}
			>
				{pathDisplay}
			</a>
			{isCurrentLocation && (
				<Text style={{fontSize: 11, opacity: .65, whiteSpace: "nowrap"}}>(this location)</Text>
			)}
			{isCurrentMap && !isCurrentLocation && (
				<Button text="Jump" p="1px 6px" style={{fontSize: 11}} onClick={onJump}/>
			)}
		</Row>
	);
});
/*
 * This file is named FrameIoV4V1.node.ts, not FrameIoV4.node.ts: the filename
 * convention strips a trailing "V<digits>" as a node-version suffix, so the
 * basename has to end in the node `version` (1) for what remains to match
 * `description.name` ("frameIoV4"). The class MUST carry the same name as the
 * file: n8n's package loader instantiates `require(file)[<file basename>]`,
 * so an export named differently makes the whole package fail to load.
 * The node type id ("frameIoV4") is unaffected by either name.
 */
import type {
	IDataObject,
	IExecuteFunctions,
	INodeExecutionData,
	INodeType,
	INodeTypeDescription,
	JsonObject,
} from 'n8n-workflow';
import { NodeApiError, NodeConnectionTypes, NodeOperationError, sleep } from 'n8n-workflow';

import { accountFields, accountOperations } from './descriptions/AccountDescription';
import { commentFields, commentOperations } from './descriptions/CommentDescription';
import { fileFields, fileOperations } from './descriptions/FileDescription';
import { folderFields, folderOperations } from './descriptions/FolderDescription';
import { projectFields, projectOperations } from './descriptions/ProjectDescription';
import { shareFields, shareOperations } from './descriptions/ShareDescription';
import { userFields, userOperations } from './descriptions/UserDescription';
import { versionStackFields, versionStackOperations } from './descriptions/VersionStackDescription';
import { workspaceFields, workspaceOperations } from './descriptions/WorkspaceDescription';
import {
	frameIoApiListRequest,
	frameIoApiRequest,
	getAccounts,
	getProjects,
	getWorkspaces,
	uploadFileParts,
} from './GenericFunctions';

function buildCommentBody(target: IDataObject, fields: IDataObject): void {
	if (fields.annotation !== undefined && fields.annotation !== '') {
		target.annotation = fields.annotation;
	}
	if (fields.completed !== undefined) {
		target.completed = fields.completed;
	}
	if (fields.duration !== undefined && fields.duration !== '') {
		target.duration = fields.duration;
	}
	if (fields.page !== undefined && fields.page !== '') {
		target.page = fields.page;
	}
	if (fields.timestamp !== undefined && fields.timestamp !== '') {
		const timestamp = String(fields.timestamp);
		target.timestamp = /^\d+$/.test(timestamp) ? Number.parseInt(timestamp, 10) : timestamp;
	}
}

/**
 * Best-effort file extension for a downloaded rendition, derived from the
 * response media type (e.g. `image/jpeg` -> `jpg`). Returns undefined when the
 * media type is missing or does not map to a plausible extension.
 */
function extensionFromMimeType(mimeType?: string): string | undefined {
	const subtype = mimeType?.split(';')[0].trim().split('/')[1];
	if (subtype === undefined) {
		return undefined;
	}
	const aliases: IDataObject = { jpeg: 'jpg', quicktime: 'mov', 'svg+xml': 'svg' };
	const extension = ((aliases[subtype] as string) ?? subtype).replace(/^x-/, '');
	return /^[a-z0-9]{1,5}$/.test(extension) ? extension : undefined;
}

function splitIds(value: string): string[] {
	return value
		.split(',')
		.map((id) => id.trim())
		.filter((id) => id.length > 0);
}

/**
 * Parse the comma-separated IDs of a bulk copy or move. The API takes between
 * 1 and 100 distinct IDs per request.
 */
function bulkIds(
	this: IExecuteFunctions,
	value: string,
	noun: string,
	itemIndex: number,
): string[] {
	const ids = [...new Set(splitIds(value))];
	if (ids.length < 1 || ids.length > 100) {
		throw new NodeOperationError(
			this.getNode(),
			`Between 1 and 100 distinct ${noun} IDs are needed, but ${ids.length} were given`,
			{ itemIndex },
		);
	}
	return ids;
}

function copyOptionsToQs(qs: IDataObject, options: IDataObject): void {
	if (options.copyComments && options.copyComments !== 'none') {
		qs.copy_comments = options.copyComments;
	}
	if (options.copyMetadata === true) {
		qs.copy_metadata = true;
	}
}

function includeToQs(qs: IDataObject, include: unknown): void {
	if (Array.isArray(include) && include.length > 0) {
		qs.include = include.join(',');
	}
}

async function waitForUploadCompletion(
	this: IExecuteFunctions,
	accountId: string,
	fileId: string,
	maxWaitTime: number,
	itemIndex: number,
): Promise<void> {
	const deadline = Date.now() + maxWaitTime * 1000;
	for (;;) {
		const response = await frameIoApiRequest.call(
			this,
			'GET',
			`/v4/accounts/${accountId}/files/${fileId}/status`,
		);
		const status = (response.data ?? {}) as IDataObject;
		if (status.upload_failed === true) {
			throw new NodeOperationError(this.getNode(), 'Frame.io reported the file upload as failed', {
				itemIndex,
			});
		}
		if (status.upload_complete === true) {
			return;
		}
		if (Date.now() >= deadline) {
			throw new NodeOperationError(
				this.getNode(),
				`The file upload did not complete within ${maxWaitTime} seconds`,
				{ itemIndex },
			);
		}
		await sleep(3000);
	}
}

export class FrameIoV4V1 implements INodeType {
	description: INodeTypeDescription = {
		displayName: 'Frame.io V4',
		name: 'frameIoV4',
		icon: { light: 'file:../../icons/frameio.svg', dark: 'file:../../icons/frameio.dark.svg' },
		group: ['transform'],
		version: [1, 2],
		defaultVersion: 2,
		subtitle: '={{$parameter["operation"] + ": " + $parameter["resource"]}}',
		description: 'Interact with the Frame.io V4 API (Adobe)',
		defaults: {
			name: 'Frame.io V4',
		},
		inputs: [NodeConnectionTypes.Main],
		outputs: [NodeConnectionTypes.Main],
		usableAsTool: true,
		builderHint: {
			searchHint:
				'Manages Frame.io V4 (Adobe) review content: projects, folders, files and uploads, version stacks, comments and review shares. Most operations need an account ID, which the Account resource lists.',
			relatedNodes: [
				{
					nodeType: 'n8n-nodes-frameio-v4.frameIoV4Trigger',
					relationHint:
						'Starts a workflow on Frame.io events such as new comments or uploaded files',
				},
			],
		},
		credentials: [
			{
				name: 'frameIoV4OAuth2Api',
				required: true,
				displayOptions: {
					show: {
						authentication: ['oAuth2'],
					},
				},
			},
			{
				name: 'frameIoV4ServerToServerApi',
				required: true,
				displayOptions: {
					show: {
						authentication: ['serverToServer'],
					},
				},
			},
			{
				name: 'frameIoV4LegacyTokenApi',
				required: true,
				displayOptions: {
					show: {
						authentication: ['legacyToken'],
					},
				},
			},
		],
		properties: [
			{
				displayName: 'Authentication',
				name: 'authentication',
				type: 'options',
				options: [
					{
						name: 'Legacy Developer Token',
						value: 'legacyToken',
						description:
							'Transitional option for V4-migrated accounts not yet administered via the Adobe Admin Console',
					},
					{
						name: 'OAuth2',
						value: 'oAuth2',
						description: 'OAuth2 user authentication via Adobe IMS (recommended)',
					},
					{
						name: 'Server-to-Server',
						value: 'serverToServer',
						description:
							'Adobe IMS client credentials, only for accounts administered via the Adobe Admin Console',
					},
				],
				default: 'oAuth2',
			},
			{
				displayName: 'Resource',
				name: 'resource',
				type: 'options',
				noDataExpression: true,
				options: [
					{ name: 'Account', value: 'account' },
					{ name: 'Comment', value: 'comment' },
					{ name: 'File', value: 'file' },
					{ name: 'Folder', value: 'folder' },
					{ name: 'Project', value: 'project' },
					{ name: 'Share', value: 'share' },
					{ name: 'User', value: 'user' },
					{ name: 'Version Stack', value: 'versionStack' },
					{ name: 'Workspace', value: 'workspace' },
				],
				default: 'file',
			},
			{
				displayName: 'Account Name or ID',
				name: 'accountId',
				type: 'options',
				typeOptions: {
					loadOptionsMethod: 'getAccounts',
				},
				required: true,
				default: '',
				description:
					'Choose from the list, or specify an ID using an <a href="https://docs.n8n.io/code/expressions/">expression</a>',
				displayOptions: {
					hide: {
						resource: ['account', 'user'],
					},
				},
			},
			...accountOperations,
			...accountFields,
			...commentOperations,
			...commentFields,
			...fileOperations,
			...fileFields,
			...folderOperations,
			...folderFields,
			...projectOperations,
			...projectFields,
			...shareOperations,
			...shareFields,
			...userOperations,
			...userFields,
			...versionStackOperations,
			...versionStackFields,
			...workspaceOperations,
			...workspaceFields,
		],
	};

	methods = {
		loadOptions: {
			getAccounts,
			getWorkspaces,
			getProjects,
		},
	};

	async execute(this: IExecuteFunctions): Promise<INodeExecutionData[][]> {
		const items = this.getInputData();
		const returnData: INodeExecutionData[] = [];
		const resource = this.getNodeParameter('resource', 0);
		const operation = this.getNodeParameter('operation', 0);
		// Version 2 moved optional fields into collections; version 1 nodes keep
		// reading them from the top level, where their workflows saved them.
		const isV1 = this.getNode().typeVersion < 2;

		for (let i = 0; i < items.length; i++) {
			try {
				let responseData: IDataObject | IDataObject[] | undefined;

				if (resource === 'account') {
					if (operation === 'getAll') {
						const options = this.getNodeParameter('options', i, {}) as IDataObject;
						const qs: IDataObject = {};
						if (options.sort) {
							qs.sort = options.sort;
						}
						responseData = await frameIoApiListRequest.call(this, i, '/v4/accounts', qs);
					} else if (operation === 'search') {
						const accountId = this.getNodeParameter('accountId', i) as string;
						const query = this.getNodeParameter('query', i) as string;
						const options = this.getNodeParameter('options', i, {}) as IDataObject;
						const engine = isV1
							? (this.getNodeParameter('engine', i) as string)
							: ((options.engine as string) ?? 'lexical');
						const body: IDataObject = { engine, query };
						const searchIn = (options.searchIn ?? []) as string[];
						if (searchIn.length > 0) {
							body.filters = {
								files_and_version_stacks: searchIn.includes('files_and_version_stacks'),
								folders: searchIn.includes('folders'),
								projects: searchIn.includes('projects'),
							};
						}
						responseData = await frameIoApiListRequest.call(
							this,
							i,
							`/v4/accounts/${accountId}/search`,
							{},
							'POST',
							body,
						);
					}
				} else if (resource === 'user') {
					if (operation === 'getCurrentUser') {
						const response = await frameIoApiRequest.call(this, 'GET', '/v4/me');
						responseData = response.data as IDataObject;
					}
				} else {
					const accountId = this.getNodeParameter('accountId', i) as string;

					if (resource === 'workspace') {
						if (operation === 'create') {
							const name = this.getNodeParameter('name', i) as string;
							const response = await frameIoApiRequest.call(
								this,
								'POST',
								`/v4/accounts/${accountId}/workspaces`,
								{ data: { name } },
							);
							responseData = response.data as IDataObject;
						} else if (operation === 'delete') {
							const workspaceId = this.getNodeParameter('workspaceId', i) as string;
							await frameIoApiRequest.call(
								this,
								'DELETE',
								`/v4/accounts/${accountId}/workspaces/${workspaceId}`,
							);
							responseData = { success: true };
						} else if (operation === 'get') {
							const workspaceId = this.getNodeParameter('workspaceId', i) as string;
							const options = this.getNodeParameter('options', i, {}) as IDataObject;
							const qs: IDataObject = {};
							if (options.includeCreator === true) {
								qs.include = 'creator';
							}
							const response = await frameIoApiRequest.call(
								this,
								'GET',
								`/v4/accounts/${accountId}/workspaces/${workspaceId}`,
								undefined,
								qs,
							);
							responseData = response.data as IDataObject;
						} else if (operation === 'getAll') {
							const options = this.getNodeParameter('options', i, {}) as IDataObject;
							const qs: IDataObject = {};
							if (options.includeCreator === true) {
								qs.include = 'creator';
							}
							if (options.sort) {
								qs.sort = options.sort;
							}
							responseData = await frameIoApiListRequest.call(
								this,
								i,
								`/v4/accounts/${accountId}/workspaces`,
								qs,
							);
						} else if (operation === 'update') {
							const workspaceId = this.getNodeParameter('workspaceId', i) as string;
							const name = this.getNodeParameter('name', i) as string;
							const response = await frameIoApiRequest.call(
								this,
								'PATCH',
								`/v4/accounts/${accountId}/workspaces/${workspaceId}`,
								{ data: { name } },
							);
							responseData = response.data as IDataObject;
						}
					} else if (resource === 'project') {
						if (operation === 'create') {
							const workspaceId = this.getNodeParameter('workspaceId', i) as string;
							const name = this.getNodeParameter('name', i) as string;
							const additionalFields = this.getNodeParameter(
								'additionalFields',
								i,
								{},
							) as IDataObject;
							const data: IDataObject = { name };
							if (additionalFields.restricted !== undefined) {
								data.restricted = additionalFields.restricted;
							}
							const response = await frameIoApiRequest.call(
								this,
								'POST',
								`/v4/accounts/${accountId}/workspaces/${workspaceId}/projects`,
								{ data },
							);
							responseData = response.data as IDataObject;
						} else if (operation === 'delete') {
							const projectId = this.getNodeParameter('projectId', i) as string;
							await frameIoApiRequest.call(
								this,
								'DELETE',
								`/v4/accounts/${accountId}/projects/${projectId}`,
							);
							responseData = { success: true };
						} else if (operation === 'get') {
							const projectId = this.getNodeParameter('projectId', i) as string;
							const options = this.getNodeParameter('options', i, {}) as IDataObject;
							const qs: IDataObject = {};
							if (options.includeOwner === true) {
								qs.include = 'owner';
							}
							const response = await frameIoApiRequest.call(
								this,
								'GET',
								`/v4/accounts/${accountId}/projects/${projectId}`,
								undefined,
								qs,
							);
							responseData = response.data as IDataObject;
						} else if (operation === 'getAll') {
							const workspaceId = this.getNodeParameter('workspaceId', i) as string;
							const options = this.getNodeParameter('options', i, {}) as IDataObject;
							const qs: IDataObject = {};
							if (options.includeOwner === true) {
								qs.include = 'owner';
							}
							if (options.sort) {
								qs.sort = options.sort;
							}
							responseData = await frameIoApiListRequest.call(
								this,
								i,
								`/v4/accounts/${accountId}/workspaces/${workspaceId}/projects`,
								qs,
							);
						} else if (operation === 'getRecentlyDeleted') {
							const projectId = this.getNodeParameter('projectId', i) as string;
							const options = this.getNodeParameter('options', i, {}) as IDataObject;
							const qs: IDataObject = {};
							if (options.sort) {
								qs.sort = options.sort;
							}
							responseData = await frameIoApiListRequest.call(
								this,
								i,
								`/v4/accounts/${accountId}/projects/${projectId}/recently_deleted`,
								qs,
							);
						} else if (operation === 'update') {
							const projectId = this.getNodeParameter('projectId', i) as string;
							const updateFields = this.getNodeParameter('updateFields', i, {}) as IDataObject;
							const data: IDataObject = {};
							if (updateFields.name) {
								data.name = updateFields.name;
							}
							if (updateFields.restricted !== undefined) {
								data.restricted = updateFields.restricted;
							}
							if (updateFields.status) {
								data.status = updateFields.status;
							}
							// The API would accept an empty update and silently change nothing
							if (Object.keys(data).length === 0) {
								throw new NodeOperationError(
									this.getNode(),
									'Please add at least one field to update',
									{ itemIndex: i },
								);
							}
							const response = await frameIoApiRequest.call(
								this,
								'PATCH',
								`/v4/accounts/${accountId}/projects/${projectId}`,
								{ data },
							);
							responseData = response.data as IDataObject;
						}
					} else if (resource === 'folder') {
						if (operation === 'copyMany') {
							const folderIds = bulkIds.call(
								this,
								this.getNodeParameter('folderIds', i) as string,
								'folder',
								i,
							);
							const targetFolderId = this.getNodeParameter('targetFolderId', i) as string;
							const options = this.getNodeParameter('options', i, {}) as IDataObject;
							const qs: IDataObject = {};
							copyOptionsToQs(qs, options);
							const response = await frameIoApiRequest.call(
								this,
								'POST',
								`/v4/accounts/${accountId}/folders/copy`,
								{ data: { folder_ids: folderIds, parent_id: targetFolderId } },
								qs,
							);
							// A 202 Accepted (copy continuing in the background) has no result list
							responseData = Array.isArray(response.data)
								? (response.data as IDataObject[])
								: { accepted: true, folder_ids: folderIds, parent_id: targetFolderId };
						} else if (operation === 'create') {
							const folderId = this.getNodeParameter('folderId', i) as string;
							const name = this.getNodeParameter('name', i) as string;
							const response = await frameIoApiRequest.call(
								this,
								'POST',
								`/v4/accounts/${accountId}/folders/${folderId}/folders`,
								{ data: { name } },
							);
							responseData = response.data as IDataObject;
						} else if (operation === 'delete') {
							const folderId = this.getNodeParameter('folderId', i) as string;
							await frameIoApiRequest.call(
								this,
								'DELETE',
								`/v4/accounts/${accountId}/folders/${folderId}`,
							);
							responseData = { success: true };
						} else if (operation === 'get') {
							const folderId = this.getNodeParameter('folderId', i) as string;
							const options = this.getNodeParameter('options', i, {}) as IDataObject;
							const qs: IDataObject = {};
							includeToQs(qs, options.include);
							const response = await frameIoApiRequest.call(
								this,
								'GET',
								`/v4/accounts/${accountId}/folders/${folderId}`,
								undefined,
								qs,
							);
							responseData = response.data as IDataObject;
						} else if (operation === 'getAll') {
							const folderId = this.getNodeParameter('folderId', i) as string;
							const options = this.getNodeParameter('options', i, {}) as IDataObject;
							const types = (
								isV1 ? this.getNodeParameter('types', i, []) : (options.types ?? [])
							) as string[];
							const qs: IDataObject = {};
							if (types.length > 0) {
								qs.type = types.join(',');
							}
							includeToQs(qs, options.include);
							if (options.sort) {
								qs.sort = options.sort;
							}
							responseData = await frameIoApiListRequest.call(
								this,
								i,
								`/v4/accounts/${accountId}/folders/${folderId}/children`,
								qs,
							);
						} else if (operation === 'moveMany') {
							const folderIds = bulkIds.call(
								this,
								this.getNodeParameter('folderIds', i) as string,
								'folder',
								i,
							);
							const targetFolderId = this.getNodeParameter('targetFolderId', i) as string;
							const response = await frameIoApiRequest.call(
								this,
								'PATCH',
								`/v4/accounts/${accountId}/folders/move`,
								{ data: { folder_ids: folderIds, parent_id: targetFolderId } },
							);
							responseData = response.data as IDataObject[];
						} else if (operation === 'update') {
							const folderId = this.getNodeParameter('folderId', i) as string;
							const name = this.getNodeParameter('name', i) as string;
							const response = await frameIoApiRequest.call(
								this,
								'PATCH',
								`/v4/accounts/${accountId}/folders/${folderId}`,
								{ data: { name } },
							);
							responseData = response.data as IDataObject;
						}
					} else if (resource === 'file') {
						if (operation === 'copy') {
							const fileId = this.getNodeParameter('fileId', i) as string;
							const options = this.getNodeParameter('options', i, {}) as IDataObject;
							const targetFolderId =
								(
									(isV1
										? this.getNodeParameter('targetFolderId', i, '')
										: options.targetFolderId) as string | undefined
								)?.trim() ?? '';
							const qs: IDataObject = {};
							copyOptionsToQs(qs, options);
							const body = targetFolderId ? { data: { parent_id: targetFolderId } } : undefined;
							const response = await frameIoApiRequest.call(
								this,
								'POST',
								`/v4/accounts/${accountId}/files/${fileId}/copy`,
								body,
								qs,
							);
							responseData = response.data as IDataObject;
						} else if (operation === 'copyMany') {
							const fileIds = bulkIds.call(
								this,
								this.getNodeParameter('fileIds', i) as string,
								'file',
								i,
							);
							const targetFolderId = this.getNodeParameter('targetFolderId', i) as string;
							const options = this.getNodeParameter('options', i, {}) as IDataObject;
							const qs: IDataObject = {};
							copyOptionsToQs(qs, options);
							const response = await frameIoApiRequest.call(
								this,
								'POST',
								`/v4/accounts/${accountId}/files/copy`,
								{ data: { file_ids: fileIds, parent_id: targetFolderId } },
								qs,
							);
							responseData = response.data as IDataObject[];
						} else if (operation === 'delete') {
							const fileId = this.getNodeParameter('fileId', i) as string;
							await frameIoApiRequest.call(
								this,
								'DELETE',
								`/v4/accounts/${accountId}/files/${fileId}`,
							);
							responseData = { success: true };
						} else if (operation === 'download') {
							const fileId = this.getNodeParameter('fileId', i) as string;
							const binaryPropertyName = this.getNodeParameter('binaryPropertyName', i) as string;
							const rendition = isV1
								? (this.getNodeParameter('rendition', i) as string)
								: ((this.getNodeParameter('options', i, {}) as IDataObject).rendition as string) ||
									'original';
							const response = await frameIoApiRequest.call(
								this,
								'GET',
								`/v4/accounts/${accountId}/files/${fileId}`,
								undefined,
								{ include: `media_links.${rendition}` },
							);
							const file = (response.data ?? {}) as IDataObject;
							const mediaLinks = (file.media_links ?? {}) as IDataObject;
							const link = (mediaLinks[rendition] ?? {}) as IDataObject;
							const downloadUrl = (link.download_url ?? link.url) as string | null | undefined;
							if (!downloadUrl) {
								throw new NodeOperationError(
									this.getNode(),
									`The "${rendition}" rendition is not available for this file (file status: ${
										(file.status as string) ?? 'unknown'
									}). Transcoded renditions require the file to be fully processed, and some renditions do not exist for every media type.`,
									{ itemIndex: i },
								);
							}
							let downloadResponse;
							try {
								downloadResponse = await this.helpers.httpRequest({
									method: 'GET',
									url: downloadUrl,
									encoding: 'arraybuffer',
									returnFullResponse: true,
								});
							} catch (error) {
								throw new NodeApiError(this.getNode(), error as JsonObject, {
									message: `Downloading the "${rendition}" rendition of the file failed`,
									itemIndex: i,
								});
							}
							const responseHeaders = (downloadResponse.headers ?? {}) as IDataObject;
							const contentType =
								(responseHeaders['content-type'] as string) ??
								(file.media_type as string) ??
								undefined;
							let fileName = (file.name as string) ?? 'file';
							if (rendition !== 'original') {
								// A rendition has its own media type, so replace the original
								// extension instead of dropping it
								const dotIndex = fileName.lastIndexOf('.');
								const baseName = dotIndex > 0 ? fileName.slice(0, dotIndex) : fileName;
								const extension = extensionFromMimeType(contentType);
								fileName = `${baseName}_${rendition}${extension ? `.${extension}` : ''}`;
							}
							const binaryData = await this.helpers.prepareBinaryData(
								Buffer.from(downloadResponse.body as Buffer),
								fileName,
								contentType,
							);
							returnData.push({
								json: file,
								binary: { [binaryPropertyName]: binaryData },
								pairedItem: { item: i },
							});
							continue;
						} else if (operation === 'get') {
							const fileId = this.getNodeParameter('fileId', i) as string;
							const options = this.getNodeParameter('options', i, {}) as IDataObject;
							const qs: IDataObject = {};
							includeToQs(qs, options.include);
							const response = await frameIoApiRequest.call(
								this,
								'GET',
								`/v4/accounts/${accountId}/files/${fileId}`,
								undefined,
								qs,
							);
							responseData = response.data as IDataObject;
						} else if (operation === 'getAll') {
							const folderId = this.getNodeParameter('folderId', i) as string;
							const options = this.getNodeParameter('options', i, {}) as IDataObject;
							const qs: IDataObject = {};
							includeToQs(qs, options.include);
							if (options.sort) {
								qs.sort = options.sort;
							}
							responseData = await frameIoApiListRequest.call(
								this,
								i,
								`/v4/accounts/${accountId}/folders/${folderId}/files`,
								qs,
							);
						} else if (operation === 'getUploadStatus') {
							const fileId = this.getNodeParameter('fileId', i) as string;
							const response = await frameIoApiRequest.call(
								this,
								'GET',
								`/v4/accounts/${accountId}/files/${fileId}/status`,
							);
							responseData = response.data as IDataObject;
						} else if (operation === 'move') {
							const fileId = this.getNodeParameter('fileId', i) as string;
							const targetFolderId = this.getNodeParameter('targetFolderId', i) as string;
							const response = await frameIoApiRequest.call(
								this,
								'PATCH',
								`/v4/accounts/${accountId}/files/${fileId}/move`,
								{ data: { parent_id: targetFolderId } },
							);
							responseData = response.data as IDataObject;
						} else if (operation === 'moveMany') {
							const fileIds = bulkIds.call(
								this,
								this.getNodeParameter('fileIds', i) as string,
								'file',
								i,
							);
							const targetFolderId = this.getNodeParameter('targetFolderId', i) as string;
							const response = await frameIoApiRequest.call(
								this,
								'PATCH',
								`/v4/accounts/${accountId}/files/move`,
								{ data: { file_ids: fileIds, parent_id: targetFolderId } },
							);
							responseData = response.data as IDataObject[];
						} else if (operation === 'update') {
							const fileId = this.getNodeParameter('fileId', i) as string;
							const name = this.getNodeParameter('name', i) as string;
							const response = await frameIoApiRequest.call(
								this,
								'PATCH',
								`/v4/accounts/${accountId}/files/${fileId}`,
								{ data: { name } },
							);
							responseData = response.data as IDataObject;
						} else if (operation === 'upload') {
							const folderId = this.getNodeParameter('folderId', i) as string;
							const uploadFrom = this.getNodeParameter('uploadFrom', i) as string;
							const options = this.getNodeParameter('options', i, {}) as IDataObject;

							let file: IDataObject;
							if (uploadFrom === 'url') {
								const name = this.getNodeParameter('fileName', i) as string;
								const sourceUrl = this.getNodeParameter('sourceUrl', i) as string;
								const response = await frameIoApiRequest.call(
									this,
									'POST',
									`/v4/accounts/${accountId}/folders/${folderId}/files/remote_upload`,
									{ data: { name, source_url: sourceUrl } },
								);
								file = (response.data ?? {}) as IDataObject;
							} else {
								const binaryPropertyName = this.getNodeParameter('binaryPropertyName', i) as string;
								const binaryData = this.helpers.assertBinaryData(i, binaryPropertyName);
								const buffer = await this.helpers.getBinaryDataBuffer(i, binaryPropertyName);
								const name =
									(
										(isV1 ? this.getNodeParameter('fileName', i, '') : options.fileName) as
											string | undefined
									)?.trim() ||
									binaryData.fileName ||
									'unnamed';
								const response = await frameIoApiRequest.call(
									this,
									'POST',
									`/v4/accounts/${accountId}/folders/${folderId}/files/local_upload`,
									{ data: { name, file_size: buffer.length } },
								);
								file = (response.data ?? {}) as IDataObject;
								const uploadUrls = (file.upload_urls ?? []) as Array<{
									size: number;
									url: string;
								}>;
								if (uploadUrls.length === 0) {
									throw new NodeOperationError(
										this.getNode(),
										'Frame.io did not return any upload URLs for the file',
										{ itemIndex: i },
									);
								}
								await uploadFileParts.call(
									this,
									uploadUrls,
									buffer,
									(file.media_type as string) ?? 'application/octet-stream',
								);
							}

							if (options.waitForUpload === true) {
								const maxWaitTime = (options.maxWaitTime as number) ?? 120;
								await waitForUploadCompletion.call(
									this,
									accountId,
									file.id as string,
									maxWaitTime,
									i,
								);
								const response = await frameIoApiRequest.call(
									this,
									'GET',
									`/v4/accounts/${accountId}/files/${file.id}`,
								);
								responseData = response.data as IDataObject;
							} else {
								responseData = file;
							}
						}
					} else if (resource === 'comment') {
						if (operation === 'create') {
							const fileId = this.getNodeParameter('fileId', i) as string;
							const text = this.getNodeParameter('text', i) as string;
							const additionalFields = this.getNodeParameter(
								'additionalFields',
								i,
								{},
							) as IDataObject;
							const data: IDataObject = { text };
							buildCommentBody(data, additionalFields);
							const response = await frameIoApiRequest.call(
								this,
								'POST',
								`/v4/accounts/${accountId}/files/${fileId}/comments`,
								{ data },
							);
							responseData = response.data as IDataObject;
						} else if (operation === 'delete') {
							const commentId = this.getNodeParameter('commentId', i) as string;
							await frameIoApiRequest.call(
								this,
								'DELETE',
								`/v4/accounts/${accountId}/comments/${commentId}`,
							);
							responseData = { success: true };
						} else if (operation === 'get') {
							const commentId = this.getNodeParameter('commentId', i) as string;
							const options = this.getNodeParameter('options', i, {}) as IDataObject;
							const qs: IDataObject = {};
							includeToQs(qs, options.include);
							if (options.timestampAsTimecode === true) {
								qs.timestamp_as_timecode = true;
							}
							const response = await frameIoApiRequest.call(
								this,
								'GET',
								`/v4/accounts/${accountId}/comments/${commentId}`,
								undefined,
								qs,
							);
							responseData = response.data as IDataObject;
						} else if (operation === 'getAll') {
							const fileId = this.getNodeParameter('fileId', i) as string;
							const options = this.getNodeParameter('options', i, {}) as IDataObject;
							const include = Array.isArray(options.include)
								? [...(options.include as string[])]
								: [];
							const sort = options.sort as string | undefined;
							// The API requires the owner to be included when sorting by owner
							if (sort?.startsWith('owner') && !include.includes('owner')) {
								include.push('owner');
							}
							const qs: IDataObject = {};
							includeToQs(qs, include);
							if (sort) {
								qs.sort = sort;
							}
							if (options.timestampAsTimecode === true) {
								qs.timestamp_as_timecode = true;
							}
							responseData = await frameIoApiListRequest.call(
								this,
								i,
								`/v4/accounts/${accountId}/files/${fileId}/comments`,
								qs,
							);
						} else if (operation === 'update') {
							const commentId = this.getNodeParameter('commentId', i) as string;
							const updateFields = this.getNodeParameter('updateFields', i, {}) as IDataObject;
							const text = ((isV1 ? this.getNodeParameter('text', i, '') : updateFields.text) ??
								'') as string;
							// The API keeps the current text when it is omitted
							const data: IDataObject = text === '' ? {} : { text };
							buildCommentBody(data, updateFields);
							if (Object.keys(data).length === 0) {
								throw new NodeOperationError(
									this.getNode(),
									isV1
										? 'Please enter a new text or add at least one field to update'
										: 'Please add at least one field to update',
									{ itemIndex: i },
								);
							}
							const response = await frameIoApiRequest.call(
								this,
								'PATCH',
								`/v4/accounts/${accountId}/comments/${commentId}`,
								{ data },
							);
							responseData = response.data as IDataObject;
						}
					} else if (resource === 'share') {
						if (operation === 'addAsset') {
							const shareId = this.getNodeParameter('shareId', i) as string;
							const assetId = this.getNodeParameter('assetId', i) as string;
							const response = await frameIoApiRequest.call(
								this,
								'POST',
								`/v4/accounts/${accountId}/shares/${shareId}/assets`,
								{ data: { asset_id: assetId } },
							);
							responseData = response.data as IDataObject;
						} else if (operation === 'create') {
							const projectId = this.getNodeParameter('projectId', i) as string;
							const name = this.getNodeParameter('name', i) as string;
							const additionalFields = this.getNodeParameter(
								'additionalFields',
								i,
								{},
							) as IDataObject;
							const data: IDataObject = {
								type: 'asset',
								name,
								access: isV1
									? (this.getNodeParameter('access', i) as string)
									: (additionalFields.access ?? 'public'),
							};
							if (additionalFields.assetIds) {
								const assetIds = splitIds(additionalFields.assetIds as string);
								// The API rejects an empty array (minItems: 1)
								if (assetIds.length > 0) {
									data.asset_ids = assetIds;
								}
							}
							if (additionalFields.description) {
								data.description = additionalFields.description;
							}
							if (additionalFields.downloadingEnabled !== undefined) {
								data.downloading_enabled = additionalFields.downloadingEnabled;
							}
							if (additionalFields.expiration) {
								data.expiration = additionalFields.expiration;
							}
							if (additionalFields.passphrase) {
								data.passphrase = additionalFields.passphrase;
							}
							const response = await frameIoApiRequest.call(
								this,
								'POST',
								`/v4/accounts/${accountId}/projects/${projectId}/shares`,
								{ data },
							);
							responseData = response.data as IDataObject;
						} else if (operation === 'delete') {
							const shareId = this.getNodeParameter('shareId', i) as string;
							await frameIoApiRequest.call(
								this,
								'DELETE',
								`/v4/accounts/${accountId}/shares/${shareId}`,
							);
							responseData = { success: true };
						} else if (operation === 'get') {
							const shareId = this.getNodeParameter('shareId', i) as string;
							const response = await frameIoApiRequest.call(
								this,
								'GET',
								`/v4/accounts/${accountId}/shares/${shareId}`,
							);
							responseData = response.data as IDataObject;
						} else if (operation === 'getActivities') {
							const shareId = this.getNodeParameter('shareId', i) as string;
							const options = this.getNodeParameter('options', i, {}) as IDataObject;
							const qs: IDataObject = {};
							if (options.includeUser === true) {
								qs.include = 'user';
							}
							responseData = await frameIoApiListRequest.call(
								this,
								i,
								`/v4/accounts/${accountId}/shares/${shareId}/activities`,
								qs,
							);
						} else if (operation === 'getAssets') {
							const shareId = this.getNodeParameter('shareId', i) as string;
							const options = this.getNodeParameter('options', i, {}) as IDataObject;
							const qs: IDataObject = {};
							includeToQs(qs, options.include);
							if (options.sort) {
								qs.sort = options.sort;
							}
							responseData = await frameIoApiListRequest.call(
								this,
								i,
								`/v4/accounts/${accountId}/shares/${shareId}/assets`,
								qs,
							);
						} else if (operation === 'getAll') {
							const projectId = this.getNodeParameter('projectId', i) as string;
							const options = this.getNodeParameter('options', i, {}) as IDataObject;
							const qs: IDataObject = {};
							if (options.sort) {
								qs.sort = options.sort;
							}
							responseData = await frameIoApiListRequest.call(
								this,
								i,
								`/v4/accounts/${accountId}/projects/${projectId}/shares`,
								qs,
							);
						} else if (operation === 'removeAsset') {
							const shareId = this.getNodeParameter('shareId', i) as string;
							const assetId = this.getNodeParameter('assetId', i) as string;
							const response = await frameIoApiRequest.call(
								this,
								'DELETE',
								`/v4/accounts/${accountId}/shares/${shareId}/assets/${assetId}`,
							);
							responseData = response.data as IDataObject;
						} else if (operation === 'update') {
							const shareId = this.getNodeParameter('shareId', i) as string;
							const updateFields = this.getNodeParameter('updateFields', i, {}) as IDataObject;
							const data: IDataObject = {};
							if (updateFields.access) {
								data.access = updateFields.access;
							}
							if (updateFields.description) {
								data.description = updateFields.description;
							}
							if (updateFields.downloadingEnabled !== undefined) {
								data.downloading_enabled = updateFields.downloadingEnabled;
							}
							if (updateFields.expiration) {
								data.expiration = updateFields.expiration;
							}
							if (updateFields.name) {
								data.name = updateFields.name;
							}
							if (updateFields.passphrase) {
								data.passphrase = updateFields.passphrase;
							}
							// The API rejects an empty update (minProperties: 1)
							if (Object.keys(data).length === 0) {
								throw new NodeOperationError(
									this.getNode(),
									'Please add at least one field to update',
									{ itemIndex: i },
								);
							}
							const response = await frameIoApiRequest.call(
								this,
								'PATCH',
								`/v4/accounts/${accountId}/shares/${shareId}`,
								{ data },
							);
							responseData = response.data as IDataObject;
						}
					} else if (resource === 'versionStack') {
						if (operation === 'create') {
							const folderId = this.getNodeParameter('folderId', i) as string;
							const fileIds = this.getNodeParameter('fileIds', i) as string;
							const ids = [...new Set(splitIds(fileIds))];
							if (ids.length < 2 || ids.length > 10) {
								throw new NodeOperationError(
									this.getNode(),
									`A version stack needs between 2 and 10 distinct file IDs, but ${ids.length} were given`,
									{ itemIndex: i },
								);
							}
							const response = await frameIoApiRequest.call(
								this,
								'POST',
								`/v4/accounts/${accountId}/folders/${folderId}/version_stacks`,
								{ data: { file_ids: ids } },
							);
							responseData = response.data as IDataObject;
						} else if (operation === 'get') {
							const versionStackId = this.getNodeParameter('versionStackId', i) as string;
							const options = this.getNodeParameter('options', i, {}) as IDataObject;
							const qs: IDataObject = {};
							includeToQs(qs, options.include);
							const response = await frameIoApiRequest.call(
								this,
								'GET',
								`/v4/accounts/${accountId}/version_stacks/${versionStackId}`,
								undefined,
								qs,
							);
							responseData = response.data as IDataObject;
						} else if (operation === 'getChildren') {
							const versionStackId = this.getNodeParameter('versionStackId', i) as string;
							const options = this.getNodeParameter('options', i, {}) as IDataObject;
							const qs: IDataObject = {};
							includeToQs(qs, options.include);
							if (options.sort) {
								qs.sort = options.sort;
							}
							responseData = await frameIoApiListRequest.call(
								this,
								i,
								`/v4/accounts/${accountId}/version_stacks/${versionStackId}/children`,
								qs,
							);
						} else if (operation === 'getAll') {
							const folderId = this.getNodeParameter('folderId', i) as string;
							const options = this.getNodeParameter('options', i, {}) as IDataObject;
							const qs: IDataObject = {};
							includeToQs(qs, options.include);
							if (options.sort) {
								qs.sort = options.sort;
							}
							responseData = await frameIoApiListRequest.call(
								this,
								i,
								`/v4/accounts/${accountId}/folders/${folderId}/version_stacks`,
								qs,
							);
						}
					}
				}

				if (responseData === undefined) {
					throw new NodeOperationError(
						this.getNode(),
						`The operation "${operation}" is not supported for resource "${resource}"`,
						{ itemIndex: i },
					);
				}

				const executionData = this.helpers.constructExecutionMetaData(
					this.helpers.returnJsonArray(responseData),
					{ itemData: { item: i } },
				);
				returnData.push(...executionData);
			} catch (error) {
				if (this.continueOnFail()) {
					returnData.push({
						json: { error: (error as Error).message },
						pairedItem: { item: i },
					});
					continue;
				}
				if (error instanceof NodeApiError || error instanceof NodeOperationError) {
					const alreadyWrapped = error;
					throw alreadyWrapped;
				}
				throw new NodeOperationError(this.getNode(), error as Error, { itemIndex: i });
			}
		}

		return [returnData];
	}
}

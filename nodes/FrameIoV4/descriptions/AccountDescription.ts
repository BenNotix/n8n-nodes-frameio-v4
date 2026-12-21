import type { INodeProperties } from 'n8n-workflow';

export const accountOperations: INodeProperties[] = [
	{
		displayName: 'Operation',
		name: 'operation',
		type: 'options',
		noDataExpression: true,
		displayOptions: {
			show: {
				resource: ['account'],
			},
		},
		options: [
			{
				name: 'Get Many',
				value: 'getAll',
				description: 'List the accounts the authenticated user belongs to',
				action: 'Get many accounts',
			},
			{
				name: 'Search',
				value: 'search',
				description: 'Search the files, version stacks, folders and projects of an account',
				action: 'Search an account',
			},
		],
		default: 'getAll',
	},
];

export const accountFields: INodeProperties[] = [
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
			show: {
				resource: ['account'],
				operation: ['search'],
			},
		},
	},
	{
		displayName: 'Query',
		name: 'query',
		type: 'string',
		required: true,
		default: '',
		description: 'Text to search for',
		displayOptions: {
			show: {
				resource: ['account'],
				operation: ['search'],
			},
		},
	},
	{
		displayName: 'Search Engine',
		name: 'engine',
		type: 'options',
		options: [
			{
				name: 'Keyword',
				value: 'lexical',
				description: 'Match the words of the query',
			},
			{
				name: 'Natural Language',
				value: 'nlp',
				description: 'Interpret the query as a description, e.g. "red car driving on a highway"',
			},
		],
		default: 'lexical',
		displayOptions: {
			show: {
				'@version': [1],
				resource: ['account'],
				operation: ['search'],
			},
		},
	},
	{
		displayName: 'Return All',
		name: 'returnAll',
		type: 'boolean',
		default: false,
		description: 'Whether to return all results or only up to a given limit',
		displayOptions: {
			show: {
				resource: ['account'],
				operation: ['getAll', 'search'],
			},
		},
	},
	{
		displayName: 'Limit',
		name: 'limit',
		type: 'number',
		default: 50,
		typeOptions: {
			minValue: 1,
		},
		description: 'Max number of results to return',
		displayOptions: {
			show: {
				resource: ['account'],
				operation: ['getAll', 'search'],
				returnAll: [false],
			},
		},
	},
	{
		displayName: 'Options',
		name: 'options',
		type: 'collection',
		placeholder: 'Add option',
		default: {},
		displayOptions: {
			show: {
				resource: ['account'],
				operation: ['getAll'],
			},
		},
		options: [
			{
				displayName: 'Sort',
				name: 'sort',
				type: 'options',
				options: [
					{ name: 'Created At Ascending', value: 'created_at_asc' },
					{ name: 'Created At Descending', value: 'created_at_desc' },
					{ name: 'Display Name Ascending', value: 'display_name_asc' },
					{ name: 'Display Name Descending', value: 'display_name_desc' },
				],
				default: 'display_name_asc',
				description: 'Order in which to return the accounts',
			},
		],
	},
	{
		displayName: 'Options',
		name: 'options',
		type: 'collection',
		placeholder: 'Add option',
		default: {},
		displayOptions: {
			show: {
				resource: ['account'],
				operation: ['search'],
			},
		},
		options: [
			{
				displayName: 'Search Engine',
				name: 'engine',
				type: 'options',
				options: [
					{
						name: 'Keyword',
						value: 'lexical',
						description: 'Match the words of the query',
					},
					{
						name: 'Natural Language',
						value: 'nlp',
						description:
							'Interpret the query as a description, e.g. "red car driving on a highway"',
					},
				],
				default: 'lexical',
				displayOptions: { show: { '@version': [{ _cnd: { gte: 2 } }] } },
				description: 'How to interpret the query. Defaults to Keyword.',
			},
			{
				displayName: 'Search In',
				name: 'searchIn',
				type: 'multiOptions',
				options: [
					{ name: 'Files and Version Stacks', value: 'files_and_version_stacks' },
					{ name: 'Folders', value: 'folders' },
					{ name: 'Projects', value: 'projects' },
				],
				default: [],
				description: 'Types of results to return. Leave empty to search all of them.',
			},
		],
	},
];

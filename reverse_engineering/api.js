'use strict';

const redshiftHelper = require('./helpers/redshiftHelper');
const _ = require('lodash');

// The Redshift Data API throttles bursts of parallel requests (ThrottlingException: Rate exceeded)
const PARALLEL_REQUESTS_LIMIT = 5;

// Delete once v7.8.3 is released
const getHiddenKeys = hiddenKeys => [...hiddenKeys, 'password'];

const connect = async (connectionInfo, logger, cb) => {
	logger.clear();
	logger.log('info', connectionInfo, 'connectionInfo', getHiddenKeys(connectionInfo.hiddenKeys));
	try {
		await redshiftHelper.connect(connectionInfo, logger);
	} catch (err) {
		handleError(logger, err, cb);
	}
};

const disconnect = async (connectionInfo, logger, cb) => {
	cb();
};

const testConnection = async (connectionInfo, logger, cb) => {
	try {
		logger.clear();
		logger.log('info', connectionInfo, 'connectionInfo', getHiddenKeys(connectionInfo.hiddenKeys));
		await redshiftHelper.testConnection(connectionInfo, logger);
		cb();
	} catch (err) {
		handleError(logger, err, cb);
	}
};

const getDatabases = async (connectionInfo, loggerInstance, cb) => {
	const logger = createLogger('Retrieving schemas', loggerInstance);
	await connect(connectionInfo, loggerInstance, cb);
	try {
		cb(null, await redshiftHelper.getSchemaNames());
	} catch (err) {
		logger.error(err);
		cb({ message: err.message, stack: err.stack });
	}
};

const getDbCollectionsNames = async (connectionInfo, loggerInstance, cb, app) => {
	const async = app.require('async');
	const logger = createLogger('Retrieving databases and tables information', loggerInstance);
	await connect(connectionInfo, loggerInstance, cb);
	try {
		const schemaToFetch = connectionInfo.data?.databaseName;
		if (schemaToFetch) {
			cb(null, [await redshiftHelper.getSchemaCollectionNames(schemaToFetch, logger)]);
			return;
		}

		const redshiftSchemaNames = await redshiftHelper.getSchemaNames();
		logger.info(`Schema names: ${JSON.stringify(redshiftSchemaNames)}`);
		const dbCollectionNames = await mapItems(async, redshiftSchemaNames, PARALLEL_REQUESTS_LIMIT, schemaName =>
			redshiftHelper.getSchemaCollectionNames(schemaName, logger),
		);
		cb(null, dbCollectionNames);
	} catch (err) {
		logger.error(err);
		cb({ message: err.message, stack: err.stack });
	}
};

const getDbCollectionsData = async (data, loggerInstance, cb, app) => {
	const async = app.require('async');
	const logger = createLogger('Getting data for creation schema', loggerInstance);
	try {
		const collections = data.collectionData.collections;
		const dataBaseNames = data.collectionData.dataBaseNames;

		logger.info(`Selected entities: ${JSON.stringify(collections, null, 4)}`);

		logger.info('Getting cluster information');
		const modelData = await redshiftHelper.getModelData();

		const { packages, skippedEntities } = await dataBaseNames.reduce(
			async (resultPromise, schema) => {
				const result = await resultPromise;

				const schemaResult = await getSchemaPackages({
					async,
					schema,
					entityNames: collections[schema],
					recordSamplingSettings: data.recordSamplingSettings,
					logger,
				});

				return {
					packages: [...result.packages, ...schemaResult.packages],
					skippedEntities: [...result.skippedEntities, ...schemaResult.skippedEntities],
				};
			},

			Promise.resolve({ packages: [], skippedEntities: [] }),
		);

		if (_.isEmpty(skippedEntities)) {
			cb(null, packages, modelData);
			return;
		}

		if (_.isEmpty(packages)) {
			throw new Error(`None of the selected entities could be reverse-engineered: ${skippedEntities[0].reason}`);
		}

		cb(null, packages, { ...modelData, warning: createSkippedEntitiesWarning(skippedEntities) });
	} catch (err) {
		logger.error(err);
		cb({ message: err.message, stack: err.stack });
	}
};

const getSchemaPackages = async ({ async, schema, entityNames, recordSamplingSettings, logger }) => {
	const { entityData: names, skipped: skippedSchema } = _.isEmpty(entityNames)
		? await getEntityData({
				schema,
				entityType: 'schema',
				logger,
				getData: async () => (await redshiftHelper.getSchemaCollectionNames(schema, logger)).dbCollections,
			})
		: { entityData: entityNames };

	if (skippedSchema) {
		return { packages: [], skippedEntities: [skippedSchema] };
	}

	const entities = redshiftHelper.splitTableAndViewNames(names);

	logger.info(`Getting schema information: ${schema}`);
	const containerData = await redshiftHelper.getContainerData(schema);

	const tablesResults = await mapItems(async, entities.tables, PARALLEL_REQUESTS_LIMIT, table =>
		getEntityData({
			schema,
			entityName: table,
			entityType: 'table',
			logger,
			getData: () => getTablePackage({ schema, table, containerData, recordSamplingSettings, logger }),
		}),
	);

	const viewsResults = await mapItems(async, entities.views, PARALLEL_REQUESTS_LIMIT, view =>
		getEntityData({
			schema,
			entityName: view,
			entityType: 'view',
			logger,
			getData: () => getViewData({ schema, view, logger }),
		}),
	);

	const tablesPackages = tablesResults.filter(({ skipped }) => !skipped).map(({ entityData }) => entityData);

	const views = viewsResults.filter(({ skipped }) => !skipped).map(({ entityData }) => entityData);

	const skippedEntities = [...tablesResults, ...viewsResults]
		.filter(({ skipped }) => skipped)
		.map(({ skipped }) => skipped);

	if (_.isEmpty(views)) {
		return { packages: tablesPackages, skippedEntities };
	}

	const viewPackage = {
		dbName: schema,
		entityLevel: {},
		views,
		emptyBucket: false,
		bucketInfo: {
			...containerData,
		},
	};

	return { packages: [...tablesPackages, viewPackage], skippedEntities };
};

const getTablePackage = async ({ schema, table, containerData, recordSamplingSettings, logger }) => {
	logger.info(`Start getting data from table: "${schema}"."${table}"`);
	logger.progress({ message: `Start getting data from table`, containerName: schema, entityName: table });

	logger.info(`Getting DDL: "${schema}"."${table}"`);
	const ddl = await redshiftHelper.getTableDDL(schema, table);

	logger.info(`Getting column types: "${schema}"."${table}"`);
	const columns = await redshiftHelper.describeTable({ schemaName: schema, tableName: table, logger });

	logger.info(`Getting documents: "${schema}"."${table}"`);
	const documents = await redshiftHelper.getDocuments({
		schemaName: schema,
		tableName: table,
		columns,
		recordSamplingSettings,
		logger,
	});

	logger.info(`Fetching record for JSON schema inference: "${schema}"."${table}"`);
	logger.progress({
		message: `Fetching record for JSON schema inference`,
		containerName: schema,
		entityName: table,
	});
	const jsonSchema = redshiftHelper.getJsonSchema({ documents, columns });

	logger.info(`Schema inference: "${schema}"."${table}"`);
	logger.progress({ message: `Schema inference`, containerName: schema, entityName: table });
	const handledDocuments = redshiftHelper.handleComplexTypesDocuments(jsonSchema, documents);

	logger.info(`Data retrieved successfully: "${schema}"."${table}"`);
	logger.progress({ message: `Data retrieved successfully`, containerName: schema, entityName: table });

	return {
		dbName: schema,
		collectionName: table,
		entityLevel: {},
		documents: handledDocuments,
		views: [],
		ddl: {
			script: ddl,
			type: 'redshift',
			takeAllDdlProperties: true,
		},
		emptyBucket: false,
		validation: {
			jsonSchema,
		},
		bucketInfo: {
			...containerData,
		},
	};
};

const getViewData = async ({ schema, view, logger }) => {
	logger.info(`Start getting data from view: "${schema}"."${view}"`);
	logger.progress({ message: `Start getting data from view`, containerName: schema, entityName: view });

	logger.info(`Get view DDL: "${schema}"."${view}"`);
	const ddl = await redshiftHelper.getViewDDL(schema, view);

	logger.info(`Get view description: "${schema}"."${view}"`);
	const description = await redshiftHelper.getViewDescription(view);

	logger.info(`Data retrieved successfully: "${schema}"."${view}"`);
	logger.progress({ message: `Data retrieved successfully`, containerName: schema, entityName: view });

	return {
		name: view,
		data: {
			description,
		},
		ddl: {
			script: ddl,
			type: 'redshift',
		},
	};
};

const getEntityData = async ({ schema, entityName, entityType, logger, getData }) => {
	try {
		return { entityData: await getData() };
	} catch (err) {
		if (isConnectionError(err)) {
			throw err;
		}

		const reason = err.message;
		const entityPath = entityName ? `"${schema}"."${entityName}"` : `"${schema}"`;
		logger.error(`${entityPath} was not reverse-engineered: ${reason}`);
		logger.progress({ message: `Not reverse-engineered: ${reason}`, containerName: schema, entityName });

		return { skipped: { schema, entityName, entityType, reason } };
	}
};

const CONNECTION_ERROR_NAMES = new Set([
	'AccessDeniedException',
	'CredentialsProviderError',
	'ExpiredToken',
	'ExpiredTokenException',
	'InvalidClientTokenId',
	'InvalidSignatureException',
	'UnrecognizedClientException',
]);

const NETWORK_ERROR_CODES = new Set(['ECONNREFUSED', 'ECONNRESET', 'ENOTFOUND', 'ETIMEDOUT', 'EAI_AGAIN']);

const isConnectionError = err =>
	err === redshiftHelper.noConnectionError ||
	CONNECTION_ERROR_NAMES.has(err?.name) ||
	NETWORK_ERROR_CODES.has(err?.code) ||
	NETWORK_ERROR_CODES.has(err?.cause?.code);

const MAX_SKIPPED_ENTITIES_IN_WARNING = 10;

const createSkippedEntitiesWarning = skippedEntities => {
	const lines = skippedEntities
		.slice(0, MAX_SKIPPED_ENTITIES_IN_WARNING)
		.map(({ schema, entityName, entityType, reason }) => {
			const entityPath = entityName ? `"${schema}"."${entityName}"` : `"${schema}"`;
			return `${entityPath} (${entityType}): ${reason}`;
		});

	const moreCount = skippedEntities.length - lines.length;
	const moreLines = moreCount > 0 ? [`...and ${moreCount} more.`] : [];

	return {
		title: 'Reverse-Engineering',
		message: [
			'The following entities were not reverse-engineered:',
			...lines,
			...moreLines,
			'See the log file for details.',
		].join('\n'),
		openLog: true,
	};
};

const handleError = (logger, error, cb) => {
	const message = _.isString(error) ? error : _.get(error, 'message', 'Reverse Engineering error');
	logger.log('error', { error }, 'Reverse Engineering error');
	cb(message);
};

const createLogger = (title, logger) => {
	return {
		clear() {
			logger.clear();
		},
		info(message) {
			logger.log('info', { message }, title);
		},
		error(error) {
			if (typeof error === 'string') {
				error = new Error(error);
			}
			error = { message: error.message, stack: error.stack, error };
			logger.log('error', error, title);
		},
		progress(data) {
			logger.progress(data);
		},
	};
};

const mapItems = (async, items, limit, iteratee) =>
	new Promise((resolve, reject) => {
		async.mapLimit(
			items,
			limit,
			(item, callback) => {
				const promise = iteratee(item);

				promise.then(
					result => callback(null, result),
					error => callback(error),
				);
			},
			(error, result) => {
				if (error) {
					return reject(error);
				} else {
					return resolve(result);
				}
			},
		);
	});

module.exports = {
	connect,
	disconnect,
	testConnection,
	getDatabases,
	getDbCollectionsNames,
	getDbCollectionsData,
};

const { describe, it, mock, before, beforeEach, after } = require('node:test');
const assert = require('node:assert');
const { createHash } = require('node:crypto');
const { mkdir, mkdtemp, rm, writeFile } = require('node:fs/promises');
const { createServer } = require('node:http');
const { tmpdir } = require('node:os');
const { join } = require('node:path');

const SSO_SESSION = 'company';
const SSO_TOKEN_HOST = 'oidc.us-east-1.amazonaws.com';
const SSO_HOST = 'portal.sso.us-east-1.amazonaws.com';
const STS_HOST = 'sts.us-east-1.amazonaws.com';
const CLUSTER_HOST = 'redshift.us-east-1.amazonaws.com';
const DATA_API_HOST = 'redshift-data.us-east-1.amazonaws.com';

const inOneHour = () => new Date(Date.now() + 3_600_000);

let requests = [];

const respond = ({ body, contentType = 'application/json' }) => ({
	response: { statusCode: 200, headers: { 'content-type': contentType }, body: Buffer.from(body) },
});

const respondByHost = {
	[SSO_TOKEN_HOST]: () => respond({ body: JSON.stringify({ accessToken: 'refreshed-token', expiresIn: 3600 }) }),
	[SSO_HOST]: () =>
		respond({
			body: JSON.stringify({
				roleCredentials: {
					accessKeyId: 'SSO_KEY',
					secretAccessKey: 'sso-secret',
					sessionToken: 'sso-session',
					expiration: inOneHour().getTime(),
				},
			}),
		}),
	[STS_HOST]: () =>
		respond({
			body: `<AssumeRoleResponse><AssumeRoleResult><Credentials>
				<AccessKeyId>ROLE_KEY</AccessKeyId><SecretAccessKey>role-secret</SecretAccessKey>
				<SessionToken>role-session</SessionToken><Expiration>${inOneHour().toISOString()}</Expiration>
			</Credentials></AssumeRoleResult></AssumeRoleResponse>`,
			contentType: 'text/xml',
		}),
	[CLUSTER_HOST]: () =>
		respond({
			body: `<DescribeClustersResponse><DescribeClustersResult><Clusters><Cluster>
				<ClusterIdentifier>sales</ClusterIdentifier><MasterUsername>admin</MasterUsername>
			</Cluster></Clusters></DescribeClustersResult></DescribeClustersResponse>`,
			contentType: 'text/xml',
		}),
	[DATA_API_HOST]: () => respond({ body: JSON.stringify({ Id: '1', Status: 'FINISHED' }) }),
};

mock.module('@hackolade/fetch', {
	namedExports: {
		hckFetchAwsSdkHttpHandler: () => ({
			handle: async request => {
				requests.push(request);
				return respondByHost[request.hostname]();
			},
			updateHttpClientConfig() {},
			httpHandlerConfigs: () => ({}),
			destroy() {},
		}),
	},
});

const { testConnection } = require('../../reverse_engineering/api');

const logger = { clear() {}, log() {} };

const connect = (connectionInfo = {}) =>
	new Promise((resolve, reject) => {
		testConnection(
			{ region: 'us-east-1', clusterIdentifier: 'sales', databaseName: 'dev', hiddenKeys: [], ...connectionInfo },
			logger,
			error => (error ? reject(new Error(error)) : resolve()),
		);
	});

const getSentRequests = () =>
	requests.map(({ hostname, headers }) => ({
		host: hostname,
		key: headers.authorization?.match(/Credential=([^/]+)\//u)?.[1],
	}));

const redshiftRequestsSignedWith = key => [
	{ host: CLUSTER_HOST, key },
	{ host: DATA_API_HOST, key },
];

const startInstanceMetadataServer = async () => {
	const server = createServer((request, response) => {
		if (request.url === '/latest/api/token') {
			response.end('metadata-token');
		} else if (request.url === '/latest/meta-data/iam/security-credentials/') {
			response.end('redshift-role');
		} else {
			response.end(
				JSON.stringify({
					Code: 'Success',
					AccessKeyId: 'INSTANCE_KEY',
					SecretAccessKey: 'instance-secret',
					Token: 'instance-session',
					Expiration: inOneHour().toISOString(),
				}),
			);
		}
	});
	await new Promise(resolve => {
		server.listen(0, '127.0.0.1', resolve);
	});
	return server;
};

describe('AWS credentials', () => {
	const initialEnv = process.env;
	let home;

	before(async () => {
		home = await mkdtemp(join(tmpdir(), 'redshift-aws-'));
		const ssoCacheName = createHash('sha1').update(SSO_SESSION).digest('hex');
		await mkdir(join(home, '.aws', 'sso', 'cache'), { recursive: true });
		await writeFile(
			join(home, '.aws', 'sso', 'cache', `${ssoCacheName}.json`),
			JSON.stringify({
				accessToken: 'expired-token',
				expiresAt: '2026-01-01T00:00:00Z',
				clientId: 'client-id',
				clientSecret: 'client-secret',
				refreshToken: 'refresh-token',
			}),
		);
		await writeFile(
			join(home, '.aws', 'config'),
			`[sso-session ${SSO_SESSION}]
sso_start_url = https://example.awsapps.com/start
sso_region = us-east-1
[profile sso]
sso_session = ${SSO_SESSION}
sso_account_id = 123456789012
sso_role_name = ReadOnly
[profile role]
role_arn = arn:aws:iam::123456789012:role/ReadOnly
source_profile = keys
`,
		);
		await writeFile(
			join(home, '.aws', 'credentials'),
			`[keys]
aws_access_key_id = PROFILE_KEY
aws_secret_access_key = profile-secret
`,
		);
		await writeFile(
			join(home, 'default-profile'),
			`[default]
aws_access_key_id = DEFAULT_KEY
aws_secret_access_key = default-secret
`,
		);
	});

	beforeEach(() => {
		requests = [];
		const envWithoutAws = Object.entries(initialEnv).filter(([name]) => !name.startsWith('AWS_'));
		process.env = {
			...Object.fromEntries(envWithoutAws),
			HOME: home,
			USERPROFILE: home,
			AWS_EC2_METADATA_DISABLED: 'true',
		};
	});

	after(async () => {
		process.env = initialEnv;
		await rm(home, { recursive: true, force: true });
	});

	it('come from a profile that uses SSO through hckFetch', async () => {
		process.env.AWS_PROFILE = 'sso';

		await connect();

		assert.deepStrictEqual(getSentRequests(), [
			{ host: SSO_TOKEN_HOST, key: undefined },
			{ host: SSO_HOST, key: undefined },
			...redshiftRequestsSignedWith('SSO_KEY'),
		]);
	});

	it('come from a profile that assumes a role through hckFetch', async () => {
		process.env.AWS_PROFILE = 'role';

		await connect();

		assert.deepStrictEqual(getSentRequests(), [
			{ host: STS_HOST, key: 'PROFILE_KEY' },
			...redshiftRequestsSignedWith('ROLE_KEY'),
		]);
	});

	it('come from the environment variables before the default profile', async () => {
		process.env.AWS_ACCESS_KEY_ID = 'ENV_KEY';
		process.env.AWS_SECRET_ACCESS_KEY = 'env-secret';
		process.env.AWS_SHARED_CREDENTIALS_FILE = join(home, 'default-profile');

		await connect();

		assert.deepStrictEqual(getSentRequests(), redshiftRequestsSignedWith('ENV_KEY'));
	});

	describe('on an instance with a role', () => {
		let server;

		before(async () => {
			server = await startInstanceMetadataServer();
		});

		beforeEach(() => {
			delete process.env.AWS_EC2_METADATA_DISABLED;
			process.env.AWS_EC2_METADATA_SERVICE_ENDPOINT = `http://127.0.0.1:${server.address().port}`;
		});

		after(() => {
			server.closeAllConnections();
			server.close();
		});

		it('come from the default profile before the role', async () => {
			process.env.AWS_SHARED_CREDENTIALS_FILE = join(home, 'default-profile');

			await connect();

			assert.deepStrictEqual(getSentRequests(), redshiftRequestsSignedWith('DEFAULT_KEY'));
		});

		it('come from the role, without hckFetch, when there is no other source', async () => {
			await connect();

			assert.deepStrictEqual(getSentRequests(), redshiftRequestsSignedWith('INSTANCE_KEY'));
		});
	});

	it('typed in the connection are used instead of the profile', async () => {
		process.env.AWS_PROFILE = 'sso';

		await connect({ accessKeyId: 'TYPED_KEY', secretAccessKey: 'typed-secret' });

		assert.deepStrictEqual(getSentRequests(), redshiftRequestsSignedWith('TYPED_KEY'));
	});
});

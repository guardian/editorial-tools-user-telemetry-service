import { ContextKeys } from '@guardian/cdk/lib/constants/context-keys';
import { App } from 'aws-cdk-lib';
import { Match, Template } from 'aws-cdk-lib/assertions';
import { TelemetryStack } from './telemetry-stack';

describe('The telemetry stack', () => {
	const app = new App({
		context: {
			[ContextKeys.REPOSITORY_URL]:
				'https://github.com/guardian/editorial-tools-user-telemetry-service',
		},
	});
	const stack = new TelemetryStack(app, 'telemetry', {
		stack: 'flexible',
		stage: 'CODE',
	});
	const template = Template.fromStack(stack);

	it('matches the snapshot', () => {
		expect(template.toJSON()).toMatchSnapshot();
	});

	it('throttles the API stage', () => {
		template.hasResourceProperties('AWS::ApiGateway::Stage', {
			MethodSettings: Match.arrayWith([
				Match.objectLike({
					HttpMethod: '*',
					ResourcePath: '/*',
					ThrottlingRateLimit: 20,
					ThrottlingBurstLimit: 40,
				}),
			]),
		});
	});

	it('sends failed S3 lambda invocations to a failure queue', () => {
		template.hasResourceProperties('AWS::Lambda::EventInvokeConfig', {
			MaximumRetryAttempts: 2,
			DestinationConfig: {
				OnFailure: {
					Destination: Match.anyValue(),
				},
			},
		});
	});

	it('counts events skipped because they are too large for Kinesis', () => {
		template.hasResourceProperties('AWS::Logs::MetricFilter', {
			FilterPattern: '"kinesis-record-skipped"',
			MetricTransformations: [
				Match.objectLike({ MetricName: 'KinesisRecordsSkipped' }),
			],
		});
	});
});

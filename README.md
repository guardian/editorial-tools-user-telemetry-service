# editorial-tools-user-telemetry-service

A service to receive telemetry events and pass them on to a kinesis stream. Designed to be used across the Guardian's
internal tooling to help the Journalism stream gather data about tool usage. The package is published
as [@guardian/user-telemetry-client](https://www.npmjs.com/package/@guardian/user-telemetry-client).

The service uses [pan-domain-authentication](https://github.com/guardian/pan-domain-authentication) to authenticate
requests from clients, and [hmac](https://github.com/guardian/hmac-headers) to authenticate requests from servers.

```mermaid
flowchart LR
    subgraph "Client (Browser)"
        UTC[user-telemetry-client]
        UTP(Tracking pixel)
    end
    UTC--"HTTP POST /event (cookie w/ pan-domain-auth)"-->AG[API Gateway]
UTP--"HTTP GET /guardian-tool-accessed?app=[app]&stage=[stage]&path=[path]"-->AG
SRV[Server]--"HTTP POST /event (headers w/ hmac auth)"-->AG
subgraph "AWS (composer)"
AG-->EAL[event-api-lambda]
EAL--PutObject-->S3[(S3)]
S3--PutObject Event-->ESL[event-s3-lambda]
ESL-->K[[Kinesis]]
end
subgraph "AWS (deploy-tools)"
K-->CE[(Central ELK)]
end
```

## Sending tracking events

### Data privacy

The storage, retention and usage of tracked user data is determined by the Guardian's privacy policies. These
documents should be considered the source of truth for any data privacy questions. Especially relevant, given tracking is
intended for internal tools, is the "Employee privacy policy" and the "Use of Cookies and Usage Insights" section.
These policies can be accessed by Guardian employees via Spike.

**If there are any doubts about a particular use-case, always consult the Data Protection Officer (DPO).**

### User Telemetry Client

Events are intended to be sent via the [User Telemetry Client package](./projects/user-telemetry-client), using
the [IUserTelemetryEvent](./projects/definitions/IUserTelemetryEvent.ts) interface.

For example:

```TypeScript
const telemetryService = new UserTelemetryEventSender(url);

telemetryService.addEvent(exampleEvent);
```

Events are accumulated and sent asynchronously, with a retry mechanism in case of issues.

If events need to be sent synchronously, the `flushEvents` method can be used.

```TypeScript
await telemetryService.flushEvents();
```

#### Limits and attribution

`POST /event` rejects a request with a `400` if it contains:
- more than 500 events
- more than 50 distinct `app`/`stage`/`type` combinations
- an `app`, `stage` or `type` longer than 256 characters
- an event with more than 50 tags
- an event larger than 100KB when serialised as JSON

The API is also throttled at the API Gateway stage (100 requests/second with bursts of 200 in PROD) and
returns `429` when the limit is exceeded. Each request logs a structured `event-api-request` line with its
event count, partition count and number of S3 writes.

The service records who submitted each event in `tags.submittedBy`. This is the verified email for requests
authenticated with a pan-domain cookie. For HMAC requests it is `service:<name>` when the client sends an
`X-Gu-Tools-Service-Name` header that is covered by the HMAC signature (see the client's `hmacAuthentication`
`serviceName` option), or `hmac-authenticated-service` for legacy signatures without a service name. For cookie
requests, `tags.email` is always set to the verified email (whether or not it was supplied), and any other
identity-like tags (keys such as `Email`, `userEmail`, `user_email` or `submitted-by`, compared
case-insensitively and ignoring non-letters) are removed. This applies to every event type, including
`GUARDIAN_TOOL_ACCESSED`, so tool-access events submitted via `POST /event` are always bound to the caller.

Consumers of the data (e.g. ELK dashboards) should use `_tags.submittedBy` to distinguish events recorded by
the tracking pixel (which has no `submittedBy`) from events submitted via `POST /event`.

### Tracking Pixel

Alternatively, basic visits to a page can be identified using the `/guardian-tool-accessed` endpoint. This can be requested
either via a script or an HTML img element.

Script:

```JavaScript
const image = new Image();
image.src = "https://[telemetry-backend-domain]/guardian-tool-accessed?app=[app]&stage=[stage]&path=[path]";
```

Image Tag:

```HTML
<img height=0 width=0 src="https://[telemetry-backend-domain]/guardian-tool-accessed?app=[app]&stage=[stage]&path=[path]">
```

> [!NOTE]
> If no stage value is provided, the stage will be determined from the referrer header based on Guardian domain conventions.

## Development

### Creating the stack

In `/cdk`, run `npm i` to install dependencies, and `npm run synth` to generate cloudformation for the stack.

### Deploying the stack

To release changes, deploy the `editorial-tools-user-telemetry-service` project in Riffraff.

### Creating and deploying the package

Deploying the package should be handled automatically when changes are made to the user-telemetry-client subproject. The
merge commit for the PR (which you can edit before merging) should use the [conventional commits syntax](https://www.conventionalcommits.org/en/v1.0.0/).

### Rotating the HMAC key used by machine clients

The API allows users to authenticate using a HMAC header compatible with
[guardian/panda-hmac](https://github.com/guardian/panda-hmac). It uses a
secret key which is stored in AWS secrets manager, this is rotated regularly.

A script is available in this repository to facilitate updating this key:

```
./scripts/update-event-api-hmac-secret.sh
Preparing to update HMAC key in AWS SecretsManager

Previous key version created at: 2023-05-17T16:38:29.941000+01:00
Current key version created at: 2023-05-17T16:38:47.018000+01:00

WARNING: Changing this key may prevent machine clients from sending metrics!
~~ Machine client keys will need to be updated manually.
~~ Be aware the previous key will continue to work for 5 days, unless rotated again.

Are you sure you want to do this? [Yy]y
Done!
```

**You will have 5 days to update machine clients** that use this key, contact
the [Editorial Systems Development (ESD)](https://github.com/orgs/guardian/teams/esd) team before doing this so that the
can ensure they new key is rolled out.

### Events that failed to reach Kinesis

If the S3 event lambda (`event-s3-lambda-<STAGE>`) still fails after Lambda's asynchronous retries, the S3
notification is sent to the `event-s3-lambda-failures-<STAGE>` SQS queue (kept for 14 days) and the
`EventS3LambdaFailureQueueAlarm` alarm fires. The events themselves remain in the telemetry bucket. To re-process
them, take the S3 object keys from the queued messages and re-drive them (for example by re-invoking the S3 event
lambda with the original notification, or by running the re-drive step function starting from a marker just before
the affected keys), then delete the messages from the queue.

Each event is sent to Kinesis with a deterministic `id`, but retries re-send a whole file, so events that were
already written may be duplicated unless the ELK pipeline uses `id` as the document ID.

Events larger than the 1MiB Kinesis record limit are skipped rather than blocking the rest of their file. Each one
is logged as a JSON line with `"kind":"kinesis-record-skipped"` and its `id`, and counted by the
`EventS3LambdaSkippedKinesisRecordsAlarm` alarm (the re-drive lambda logs the same line). The skipped events remain
in their original S3 file.

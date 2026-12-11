import ndjson from "ndjson";
import Ajv from "ajv";
import { v4 as uuidv4 } from "uuid";
import cyrpto from "crypto";
import { TextEncoder } from "util";

import eventApiInputSchema from "../schema/eventApiInput.schema.json";
import { IUserTelemetryEvent } from "../../../definitions/IUserTelemetryEvent";
import { Either } from "./types";
import { s3, kinesis } from "./aws";
import { telemetryBucketName, telemetryStreamName } from "./constants";
import { PutRecordsRequestEntry } from "@aws-sdk/client-kinesis";
import {IUserTelemetryEventWithId} from "../../../definitions/IUserTelemetryEventWithId";

const ajv = new Ajv();
const validateEventApiInput = ajv.compile(eventApiInputSchema);

/**
 * Determines the stage (environment) from a hostname
 * @param hostname The hostname to extract stage from
 * @returns The extracted stage (uppercase) or undefined if stage cannot be determined
 */
export const determineStageFromHostname = (hostname: string): string | undefined => {
  if (!hostname) {
    return undefined;
  }
  
  const stageMatch = /^.*\.(?<environment>local|code|test)\.dev-gutools\.co\.uk$|^.*\.gutools\.co\.uk$/.exec(hostname);
  if (stageMatch) {
    return (stageMatch.groups?.environment || "PROD").toUpperCase();
  }
  
  return undefined;
};

const isUserTelemetryEventArray = (value: unknown): value is IUserTelemetryEvent[] =>
  Array.isArray(value) &&
  value.every((event) =>
    event !== null &&
    typeof event === "object" &&
    typeof (event as IUserTelemetryEvent).app === "string" &&
    typeof (event as IUserTelemetryEvent).stage === "string" &&
    typeof (event as IUserTelemetryEvent).type === "string" &&
    (typeof (event as IUserTelemetryEvent).value === "string" ||
    typeof (event as IUserTelemetryEvent).value === "number") &&
    typeof (event as IUserTelemetryEvent).eventTime === "string"
  );

export const parseEventJson = (
  maybeEventJson: unknown
): Either<IUserTelemetryEvent[], Ajv.ErrorObject[]> => {
  const isInputValid = validateEventApiInput(maybeEventJson);
  if (!isInputValid) {
    const error = validateEventApiInput.errors!;
    return left(error);
  }
  if (!isUserTelemetryEventArray(maybeEventJson)) {
    return left([
      {
        dataPath: "",
        schemaPath: "#/type",
        keyword: "type",
        params: { type: "array" },
        message: "Body must be an array of telemetry events",
      },
    ]);
  }
  return right(maybeEventJson);
};

export const eventApiLimits = {
  maxEventsPerRequest: 500,
  maxDistinctPartitionsPerRequest: 50,
  maxIdentifierLength: 256, // app, stage and type
  maxTagsPerEvent: 50,
  // Well below the 1 MiB Kinesis record limit, leaving room for fields added when forwarding.
  maxEventSizeInBytes: 100 * 1024,
};

/**
 * Limits applied to events submitted via the API. These are deliberately kept separate from the
 * JSON schema, which is also used to read previously stored events from S3.
 */
export const validateEventApiLimits = (events: IUserTelemetryEvent[]): string[] => {
  const errors: string[] = [];

  if (events.length > eventApiLimits.maxEventsPerRequest) {
    errors.push(`A request may contain at most ${eventApiLimits.maxEventsPerRequest} events`);
    return errors;
  }

  const partitions = new Set(events.map(getEventPathPrefix));
  if (partitions.size > eventApiLimits.maxDistinctPartitionsPerRequest) {
    errors.push(`A request may contain at most ${eventApiLimits.maxDistinctPartitionsPerRequest} distinct app/stage/type combinations`);
  }

  events.forEach((event, index) => {
    (["app", "stage", "type"] as const).forEach((field) => {
      if (event[field].length > eventApiLimits.maxIdentifierLength) {
        errors.push(`[${index}].${field} must be at most ${eventApiLimits.maxIdentifierLength} characters`);
      }
    });
    if (event.tags && Object.keys(event.tags).length > eventApiLimits.maxTagsPerEvent) {
      errors.push(`[${index}].tags may contain at most ${eventApiLimits.maxTagsPerEvent} entries`);
    }
    if (Buffer.byteLength(JSON.stringify(event)) > eventApiLimits.maxEventSizeInBytes) {
      errors.push(`[${index}] must be at most ${eventApiLimits.maxEventSizeInBytes} bytes when serialised`);
    }
  });

  return errors;
};

const getEventPathPrefix = (event: IUserTelemetryEvent) =>
  [
    event.app || "UNDEFINED",
    event.stage || "UNDEFINED",
    event.type || "UNDEFINED",
  ].join("/");

export const mapWithConcurrency = async <T, R>(
  items: T[],
  concurrency: number,
  fn: (item: T) => Promise<R>
): Promise<R[]> => {
  const results: R[] = new Array(items.length);
  let nextIndex = 0;
  const worker = async () => {
    while (nextIndex < items.length) {
      const index = nextIndex++;
      results[index] = await fn(items[index]);
    }
  };
  await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, worker));
  return results;
};

const maxConcurrentS3Writes = 10;

/**
 * @return The key of the file that's been added.
 */
export const putEventsIntoS3Bucket = async (
  events: IUserTelemetryEvent[],
  key?: string
): Promise<string[]> => {
  if (!telemetryBucketName) {
    throw new Error(
      `Configuration error: no value provided for environment variable TELEMETRY_BUCKET_NAME`
    );
  }

  // Group records by app/stage/type for writing to S3
  //
  // This function is unlikely to receive batched records
  // from multiple sources at present, but account for this
  // now to prevent possible future issues.
  const recordBatchesToWrite = new Map<string, IUserTelemetryEvent[]>();
  for (const event of events) {
    const eventPathPrefix = getEventPathPrefix(event);
    const batch = recordBatchesToWrite.get(eventPathPrefix);
    if (batch) {
      batch.push(event);
    } else {
      recordBatchesToWrite.set(eventPathPrefix, [event]);
    }
  }

  const keysWritten = await mapWithConcurrency([...recordBatchesToWrite.entries()], maxConcurrentS3Writes, ([pathPrefix, eventBatch]) => {
    // Data is partitioned by app, stage, type and day, in format YYYY-MM-DD.
    // The filename contains an ISO date to aid discovery, and a uuid to ensure uniqueness.
    const now = new Date();
    const telemetryBucketKey =
      key || `data/${pathPrefix}/${getYYYYmmddDate(now)}/${now.toISOString()}-${uuidv4()}`;
    const eventBatchJSON = convertEventsToNDJSON(eventBatch);

    const params = {
      Bucket: telemetryBucketName,
      Key: telemetryBucketKey,
      Body: eventBatchJSON,
      ContentType: "application/json",
    };

    return (
      s3.putObject(params).then((_) => telemetryBucketKey)
    );
  });

  return keysWritten;
};

export const getEventsFromS3File = async (
  Key: string
): Promise<Either<IUserTelemetryEvent[], Ajv.ErrorObject[]>> => {
  const params = {
    Bucket: telemetryBucketName,
    Key,
  };
  const file = await s3.getObject(params);
  const fileBuffer = await file.Body?.transformToString() || "";
  const maybeEventsObject = convertNDJSONToEvents(fileBuffer);
  return parseEventJson(maybeEventsObject);
};

export const convertEventsToNDJSON = (events: IUserTelemetryEvent[]) => {
  const stringify = ndjson.stringify();
  let buffer = "";
  stringify.on("data", (line) => (buffer += line));
  events.forEach((event) => stringify.write(event));
  stringify.end();
  return buffer;
};

export const convertNDJSONToEvents = (json: string) => {
  const parse = ndjson.parse();
  const events: IUserTelemetryEvent[] = [];
  parse.on("data", (line) => events.push(line));
  parse.write(json);
  parse.end();
  return events;
};

export const augmentWithId = (bucketKey: string) => (event: IUserTelemetryEvent): IUserTelemetryEventWithId => {
  const eventHash = cyrpto.createHash("sha1").update(JSON.stringify(event)).digest("hex");
  return {
    ...event,
    id: `${bucketKey.substring(bucketKey.lastIndexOf("/") + 1)}-${eventHash}`
  }
};

const oneMegabyteInBytes = 1024 * 1024;
const fiveMegabytesInBytes = 5 * oneMegabyteInBytes;
const maxRecordsPerPutRecordsRequest = 500;
const defaultMaxPutRecordsAttempts = 4;
const defaultRetryBaseDelayMillis = 100;

const recordSizeInBytes = (record: PutRecordsRequestEntry) =>
  (record.Data?.byteLength ?? 0) + Buffer.byteLength(record.PartitionKey ?? "");

const putRecordsWithRetry = async (
  records: PutRecordsRequestEntry[],
  maxAttempts: number,
  retryBaseDelayMillis: number
) => {
  let pendingRecords = records;
  for (let attempt = 1; ; attempt++) {
    const putRecordsResult = await kinesis.putRecords({
      Records: pendingRecords,
      StreamName: telemetryStreamName,
    });

    const resultEntries = putRecordsResult.Records ?? [];
    const failedEntries = resultEntries.filter((_) => !!_.ErrorCode);
    if (failedEntries.length === 0) {
      return;
    }

    console.error(`Failed to write ${failedEntries.length} of ${pendingRecords.length} records to Kinesis (attempt ${attempt} of ${maxAttempts})`, failedEntries);
    if (attempt >= maxAttempts) {
      throw new Error(`Failed to write ${failedEntries.length} records to Kinesis after ${maxAttempts} attempts.`);
    }

    // Result entries are in the same order as the request, so only retry the ones that failed
    pendingRecords = pendingRecords.filter((_, index) => !!resultEntries[index]?.ErrorCode);
    await new Promise((resolve) => setTimeout(resolve, retryBaseDelayMillis * 2 ** (attempt - 1)));
  }
};

export const putEventsToKinesisStream = async (
  events: IUserTelemetryEventWithId[],
  options?: { shouldScaleOnDemand?: boolean, maxAttempts?: number, retryBaseDelayMillis?: number }
) => {
  const mbPerSecondLimit = options?.shouldScaleOnDemand ? await commenceScaleKinesisShardCount("double") : 1;

  const chunkedRecords: PutRecordsRequestEntry[][] = [];
  let currentChunk: PutRecordsRequestEntry[] = [];
  let currentChunkSizeInBytes = 0;

  for (const event of events) {
    const dataString = JSON.stringify({
      "@timestamp": event.eventTime,
      ...event,
      tags: undefined, // 'tags' is a reserved field name since logstash v8...
      _tags: event.tags, // ... so now we re-write to _tags
    });
    const record: PutRecordsRequestEntry = {
      Data: new TextEncoder().encode(dataString),
      // Ordering doesn't matter
      PartitionKey: uuidv4(),
    };
    const sizeInBytes = recordSizeInBytes(record);

    if (sizeInBytes > oneMegabyteInBytes) {
      // Kinesis would reject the whole request, so skip it rather than block the remaining events.
      // The event remains in its S3 file. This line is matched by a CloudWatch metric filter and alarm.
      console.error(JSON.stringify({
        kind: "kinesis-record-skipped",
        id: event.id,
        bytes: sizeInBytes,
        limitBytes: oneMegabyteInBytes,
      }));
      continue;
    }

    if (
      currentChunk.length >= maxRecordsPerPutRecordsRequest ||
      currentChunkSizeInBytes + sizeInBytes > fiveMegabytesInBytes
    ) {
      chunkedRecords.push(currentChunk);
      currentChunk = [];
      currentChunkSizeInBytes = 0;
    }
    currentChunk.push(record);
    currentChunkSizeInBytes += sizeInBytes;
  }
  if (currentChunk.length > 0) {
    chunkedRecords.push(currentChunk);
  }

  for (const Records of chunkedRecords) {
    const chunkStartTime = new Date().getTime();
    await putRecordsWithRetry(
      Records,
      options?.maxAttempts ?? defaultMaxPutRecordsAttempts,
      options?.retryBaseDelayMillis ?? defaultRetryBaseDelayMillis
    );

    console.log(`Written ${Records.length} of ${events.length} events to Kinesis`);

    const chunkEndTime = new Date().getTime();
    const chunkDurationInMillis = chunkEndTime - chunkStartTime;
    const spacingMillisBasedOnMbPerSecondLimit = 1000 / mbPerSecondLimit;

    if(chunkedRecords.length > 1 && chunkDurationInMillis < spacingMillisBasedOnMbPerSecondLimit){
      await new Promise(resolve => setTimeout(resolve, spacingMillisBasedOnMbPerSecondLimit - chunkDurationInMillis));
    }
  }
};

export const getEventsFromKinesisStream = async () => {
  const streamDescription = await kinesis
    .describeStream({ StreamName: telemetryStreamName });
  const shardIterator = await kinesis
    .getShardIterator({
      ShardId: streamDescription.StreamDescription?.Shards?.[0]?.ShardId!,
      StreamName: telemetryStreamName,
      ShardIteratorType: "TRIM_HORIZON",
    });
  return await kinesis
    .getRecords({
      ShardIterator: shardIterator.ShardIterator!,
    });
};

export const commenceScaleKinesisShardCount = async (operation: "double" | "half"): Promise<number> => {
  const streamStatus = await kinesis.describeStream({ StreamName: telemetryStreamName })
    .then(_ => _.StreamDescription?.StreamStatus);
  // if lots of scaling has taken place in the retention period of the stream, there are too may shards returned in the describeStream result, so we need to count shards explicitly
  const activeShards = await kinesis.listShards({ StreamName: telemetryStreamName, ShardFilter: { Type: "AT_LATEST" }})
    .then(_ => _.Shards!.filter(_ => !_.SequenceNumberRange?.EndingSequenceNumber));
  const currentShardCount = activeShards.length;

  if(streamStatus === "UPDATING"){
    console.log("Kinesis stream is already updating");
    return currentShardCount;
  }
  else if(operation === "half" && currentShardCount === 1){
    console.log("Kinesis stream is already at 1 shard");
    return currentShardCount;
  }
  else if(operation === "half"){
    const desiredShards = Math.ceil(currentShardCount / 2);
    console.log("Scaling down Kinesis stream to", desiredShards, "shards...");
    await kinesis.updateShardCount({
      StreamName: telemetryStreamName,
      TargetShardCount: desiredShards,
      ScalingType: "UNIFORM_SCALING",
    });
    return desiredShards; // when scaling down we can return the desired number of shards, so that if we're still sending messages we don't send too many once the reduced shard count kicks in
  }
  else if(operation === "double" && currentShardCount >= 32){
    // we can only reach 32 shards and scale back down in the same 24-hour period, so do nothing
    console.log("Kinesis stream is already at 32 shards, not scaling up further");
    return currentShardCount;
  }
  else {
    const desiredShards = currentShardCount * 2;
    console.log("Scaling up Kinesis stream to", desiredShards, "shards...");
    await kinesis.updateShardCount({
      StreamName: telemetryStreamName,
      TargetShardCount: desiredShards,
      ScalingType: "UNIFORM_SCALING",
    });
    return currentShardCount; //  return current shard count since it takes a few mins to update, and we don't want to get throttled
  }
}

export const getYYYYmmddDate = (date: Date) => date.toISOString().split("T")[0];

/**
 * Constructors for the Either type.
 */
export const left = <Value, Error>(error: Error): Either<Value, Error> => ({
  value: undefined,
  error,
});
export const right = <Value, Error>(value: Value): Either<Value, Error> => ({
  value,
  error: undefined,
});

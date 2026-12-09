import { APIGatewayProxyResult, S3Event } from "aws-lambda";
import { createOkResponse, createErrorResponse } from "../lib/response";
import {augmentWithId, getEventsFromS3File, putEventsToKinesisStream} from "../lib/util";

export const handler = async (
  event: S3Event
): Promise<APIGatewayProxyResult> => {
  const records = event?.Records ?? [];
  let eventsWritten = 0;
  let errorResponse: APIGatewayProxyResult | undefined;

  if (records.length === 0) {
    const message = "S3 data not present in received event";
    console.error(message, event);
    return {
      statusCode: 400,
      body: JSON.stringify(createErrorResponse(message, event)),
    };
  }

  // Notifications may be batched, so process every record rather than only the first
  for (const record of records) {
    const Bucket = record?.s3?.bucket.name;
    const encodedKey = record?.s3?.object.key;
    const Key = encodedKey && decodeURIComponent(encodedKey);

    console.log(`Attempting to read from file at s3://${Bucket}/${Key}`);

    if (!Bucket || !Key) {
      const message = "S3 data not present in received event";
      console.error(message, record);
      errorResponse ??= {
        statusCode: 400,
        body: JSON.stringify(createErrorResponse(message, event)),
      };
      continue;
    }

    const maybeEvents = await getEventsFromS3File(Key);

    if (maybeEvents.error) {
      const message = `Invalid data in file with key ${Key}`;
      console.error(message, maybeEvents.error);
      errorResponse ??= {
        statusCode: 400,
        body: JSON.stringify(createErrorResponse(message, maybeEvents.error)),
      };
      continue;
    }

    // Throws if any records still fail after retrying, so the asynchronous S3 invocation is retried rather than acknowledged
    await putEventsToKinesisStream(maybeEvents.value.map(augmentWithId(Key)));
    eventsWritten += maybeEvents.value.length;
  }

  if (errorResponse) {
    return errorResponse;
  }

  const message = `Written ${eventsWritten} events to Kinesis`;
  console.log(message);
  return {
    statusCode: 201,
    body: JSON.stringify(createOkResponse(message)),
  };
};

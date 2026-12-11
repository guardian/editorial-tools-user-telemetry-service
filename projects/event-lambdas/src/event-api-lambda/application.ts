import express from "express";
import { Request, Response } from "express";

import { putEventsIntoS3Bucket, parseEventJson, determineStageFromHostname, validateEventApiLimits } from "../lib/util";
import {AuthenticatedCaller, authenticated, authenticatePandaUser} from "../lib/authentication";
import { applyErrorResponse, applyOkResponse } from "./util";
import type { AppConfig } from "./index";
import {User} from "@guardian/pan-domain-node";
import {IUserTelemetryEvent} from "../../../definitions/IUserTelemetryEvent";
import * as url from "url";
import {app as lambdaApp, stage as lambdaStage} from "../lib/constants"

export const hmacServiceSubmitter = "hmac-authenticated-service";

const identityTagKeys = new Set(["email", "useremail", "submittedby"]);
const isIdentityTagKey = (key: string) => identityTagKeys.has(key.toLowerCase().replace(/[^a-z]/g, ""));

/**
 * Records the authenticated submitter on each event, so callers cannot attribute events to someone else.
 * For cookie-authenticated users, any identity-like tags (e.g. `Email`, `user_email`, `submittedBy`) are
 * removed and `email` is always set to the verified user, so every event (including GUARDIAN_TOOL_ACCESSED)
 * is bound to the caller. HMAC-authenticated services are trusted to set `email` on behalf of their users.
 */
export const attributeEventToCaller = (caller: AuthenticatedCaller) => (event: IUserTelemetryEvent): IUserTelemetryEvent => {
  if (caller.kind === "user") {
    const tags = Object.fromEntries(
      Object.entries(event.tags ?? {}).filter(([key]) => !isIdentityTagKey(key))
    );
    return { ...event, tags: { ...tags, email: caller.email, submittedBy: caller.email } };
  }
  const submittedBy = caller.serviceName ? `service:${caller.serviceName}` : hmacServiceSubmitter;
  return { ...event, tags: { ...event.tags, submittedBy } };
};

export const createApp = (initConfig: AppConfig): express.Application => {
  const app = express();

  app.use((req, res, next) => {
    const host = req.get("origin") || "";
    if (
      host.endsWith(".gutools.co.uk") ||
      host.endsWith(".dev-gutools.co.uk")
    ) {
      res.header("Access-Control-Allow-Headers", "Content-Type");
      res.header("Access-Control-Allow-Origin", req.get("origin"));
      res.header("Access-Control-Allow-Methods", "OPTIONS,POST,GET");
      res.header("Access-Control-Allow-Credentials", "true");
      res.header("Access-Control-Max-Age", "86400");
    }
    next();
  });

  app.get("/healthcheck", (_: Request, res: Response) => {
    applyOkResponse(res, 200, "This is the Event API app.");
  });

  app.post(
    "/event",
    express.json({ limit: "1mb" }),
    async (req: Request, res: Response) =>
      authenticated(
        initConfig.panDomainAuthentication,
        initConfig.pandaHmacAuthentication,
        req,
        res,
        async (caller) => {
          if (!req.body) {
            applyErrorResponse(res, 401, "Missing request body");
            return;
          }

          const maybeEventData = parseEventJson(req.body);

          if (maybeEventData.error) {
            applyErrorResponse(
              res,
              400,
              "Incorrect event format",
              maybeEventData.error
            );
            return;
          }

          const limitErrors = validateEventApiLimits(maybeEventData.value);
          if (limitErrors.length > 0) {
            applyErrorResponse(res, 400, "Event API limits exceeded", limitErrors);
            return;
          }

          const attributedEvents = maybeEventData.value.map(attributeEventToCaller(caller));

          const fileKey = await putEventsIntoS3Bucket(attributedEvents);
          console.log(JSON.stringify({
            kind: "event-api-request",
            callerKind: caller.kind,
            eventCount: attributedEvents.length,
            partitionCount: fileKey.length,
            s3Writes: fileKey.length,
          }));
          console.log(
            `Added ${maybeEventData.value.length} telemetry event(s) to S3 at key ${fileKey}`
          );

          applyOkResponse(res, 201, fileKey.join(","));
        }
      )
  );

  app.get("/guardian-tool-accessed",
    async (req: Request, res: Response) =>
      authenticatePandaUser(
        initConfig.panDomainAuthentication,
        req,
        res,
        async ({email}: User) => {
          const {app, path} = req.query;
          let {stage} = req.query;
          const referrer = url.parse(req.header("referrer") || "");
          
          if ((!stage || typeof stage !== "string") && referrer.hostname) {
            stage = determineStageFromHostname(referrer.hostname);
          }

          if (!email ||
              !app || typeof app !== "string" ||
              !stage || typeof stage !== "string" ||
              !path || typeof path !== "string"
          ) {
            applyErrorResponse(
                res,
                400,
                "Incorrect event format"
            );
            return;
          }

          const logJson = JSON.stringify({
              message: "Guardian tool accessed",
              hostname: referrer.hostname,
              pathname: path,
              userEmail: email,
              referrerStage: stage
          });
          console.log(logJson);

          const viewEvent: IUserTelemetryEvent = {
            app: lambdaApp,
            stage: lambdaStage,
            type: "GUARDIAN_TOOL_ACCESSED",
            value: 1,
            eventTime: new Date().toISOString(),
            tags: {
              email,
              stage,
              app,
              path,
              ...(referrer.hostname && {
                  ["referrer-hostname"]: referrer.hostname
              }),
              ...(referrer.pathname && {
                  ["referrer-pathname"]: referrer.pathname
              })
            }
          }

          const fileKey = await putEventsIntoS3Bucket([viewEvent]);
          console.log(
              `Added telemetry tool view event to S3 at key ${fileKey}`
          );

          res.header("Cache-Control", "no-store")
          applyOkResponse(res, 204, fileKey.join(","));
        }
    )
  );

  return app;
};

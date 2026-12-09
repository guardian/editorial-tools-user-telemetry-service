import {createHmac} from "crypto";
import {GuAuthMiddleware} from "../../TelemetryService";

type HmacHeaders = {
    ["x-gu-tools-hmac-token"]: string,
    ["x-gu-tools-hmac-date"]: string,
    ["x-gu-tools-service-name"]?: string
}

/**
 * @param serviceName If given, it is sent in the `x-gu-tools-service-name` header and included in the signed
 * content, so the service records it as the submitter of the events.
 */
export function generateHmacHeaders(requestDate: Date, path: string, hmacSecretKey: string, serviceName?: string): HmacHeaders {
    const date = requestDate.toUTCString()

    const hmac = createHmac("sha256", hmacSecretKey);
    const content = date + "\n" + path + (serviceName === undefined ? "" : "\n" + serviceName);
    hmac.update(content, "utf8");

    const token = "HMAC " + hmac.digest("base64");

    return {
        ["x-gu-tools-hmac-token"]: token,
        ["x-gu-tools-hmac-date"]: date,
        ...(serviceName !== undefined && {["x-gu-tools-service-name"]: serviceName})
    }
}

export function hmacAuthentication(hmacSecretKey: string, serviceName?: string): GuAuthMiddleware {
    return (requestInit: RequestInit) => {
        return {
            ...requestInit,
            headers: new Headers({
                "Content-Type": "application/json",
                ...generateHmacHeaders(new Date(), "/event", hmacSecretKey, serviceName)
            })
        };
    }
}

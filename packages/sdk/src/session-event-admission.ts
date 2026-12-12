/** Public events share the durable mailbox with privileged control messages. */
export const URL_ELICITATION_RECORD_PREFIX = "__url_elicitation/";

const RESERVED_EVENT_FIELDS = [
    "workflowIntake", "type", "cmd", "cancelPending", "urlElicitation", "externalHold", "urlOperation",
];

function refuse(field: string): never {
    throw Object.assign(new Error(`A session event cannot carry the reserved field ${field}.`), {
        code: "INVALID_REQUEST", status: 400,
    });
}

function checkEnvelope(value: unknown): void {
    if (value === null || typeof value !== "object" || Array.isArray(value)) return;
    for (const field of RESERVED_EVENT_FIELDS) {
        if (Object.hasOwn(value, field)) refuse(field);
    }
    if (Object.keys(value).some(key => key.startsWith(URL_ELICITATION_RECORD_PREFIX))) {
        refuse(URL_ELICITATION_RECORD_PREFIX);
    }
}

/** Validate both the caller's object and the exact single serialization enqueued. */
export function serializePublicSessionEvent(eventName: string, data: unknown): string | undefined {
    if (eventName.startsWith(URL_ELICITATION_RECORD_PREFIX)) refuse(URL_ELICITATION_RECORD_PREFIX);
    checkEnvelope(data);
    const serialized = JSON.stringify(data);
    if (serialized !== undefined) checkEnvelope(JSON.parse(serialized));
    return serialized;
}

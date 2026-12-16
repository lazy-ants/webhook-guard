export interface DeliveryInput {
  headers: Headers;
  /** The raw request body, byte for byte as received. */
  body: Uint8Array;
  now: Date;
}

/** A delivery whose signature has been checked. */
export interface VerifiedDelivery {
  provider: string;
  /** Stable id of the delivery, used to detect duplicates. */
  id: string;
  topic: string;
  /** Index of the secret that matched, useful while rotating secrets. */
  secretIndex: number;
  /** When the sender says the event happened, if it says so. */
  timestamp?: Date;
  meta: Record<string, string>;
}

export interface Provider {
  readonly name: string;
  /** Throws a WebhookError when the delivery cannot be trusted. */
  verify(input: DeliveryInput): VerifiedDelivery;
}

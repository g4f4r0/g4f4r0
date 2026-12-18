export type CanaryPin = {
  readonly account: string;
  readonly gmailMessageId: string;
  readonly threadId: string;
  readonly rfcMessageId: string;
  readonly internalDate: string;
  readonly replyAll: boolean;
  readonly providerBodyHex?: string;
};

export const canaryOwners: Readonly<Record<string, string>> = {
  "gafarojohan@gmail.com": "acc_daba5cc5-b198-4bcb-a62e-ecfa8ec22ab2",
  "johan@hellogafaro.com": "acc_eed834a7-5aae-460a-8db1-7ea86866f260",
};

export const reviewedSeedPins: readonly CanaryPin[] = [{
  account: "johan@hellogafaro.com",
  gmailMessageId: "1a2378b6e623d2e3",
  threadId: "1a2378b6e623d2e3",
  rfcMessageId: "<CAKFf=qipaUqCENOLGivCaeAHMsX69HMvUGRj7UKFZ+mzgnqU6Q@mail.gmail.com>",
  internalDate: "1796228213000",
  replyAll: false,
  providerBodyHex: "43616e207765206d6565742061742031343a30303f0d0a4272696e67207468652073616d706c6520636172642e0d0a",
}];

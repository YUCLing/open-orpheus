export interface TogetherInviteParams {
  type: "together_invite";
  appinfo: string;
  desc: string;
  subDesc: string;
  avatarUrl: string;
  yes: string;
  no: string;
  userdata: string;
}

export interface TogetherInviteContract {
  getParams(): Promise<TogetherInviteParams>;
  sendAction(action: string): Promise<void>;
  events: {
    skinchange(callback: (name: string) => void): void;
  };
}

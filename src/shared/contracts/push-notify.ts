export interface PushNotifyParams {
  type: "immersive_push_notify";
  priority: "queue";
  userdata: string;
  btn_1_content: string;
  btn_2_content: string;
  free_audition: boolean;
  menu: string;
  title: string;
  cover: string;
  desc: string;
  push_icon_small: string;
  push_icon_big: string;
  daytime_formatpath: string;
  songs: {
    songName: string;
    songCover: string;
    artist: string;
  }[];
}

export interface PushNotifyContract {
  getParams(): Promise<PushNotifyParams>;
  showMenu(): Promise<void>;
  sendAction(action: string): Promise<void>;
  close(): Promise<void>;
}

# leaf-link

iPhone の Bluefy（Web Bluetooth 対応ブラウザ）で開き、日産リーフ（ZE1）の OBD2 アダプタ（ELM327 互換・BLE）から値を読んで、自分の Google Apps Script に送るページ。

- 送るのは読み取りの診断要求だけ（サービス 0x21・0x22）。ハンドル角はシフト P で止まっているときだけ読む
- 送り先と合言葉はリンクの `#` 以降で渡し、iPhone の中だけに保存する（このリポジトリには入っていない）
- 解読は OVMS（Open Vehicle Monitoring System）の Nissan Leaf の実装と同じ位置・換算

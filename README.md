# leaf-link（リーフ ⇄ Muse）

日産リーフ（ZE1・2017 年 10 月〜）の電池の残量・出力・温度・止めた場所などを、乗っている間に iPhone が読んで自分の Google アカウントに送り、Muse（Meta の AI）がその値で答えるための道具。無料（アダプタ代を除く）・パソコン不要。

**始め方: <https://degawa1013-gif.github.io/leaf-link/guide.html>**（コピーして貼る・ボタンを押すだけ。30〜40 分）

```
OBD2 アダプタ ─BLE─▶ iPhone（Bluefy で開いたこのページ）─▶ 自分の Google Apps Script ◀─ Muse
```

- iPhone のページ: <https://degawa1013-gif.github.io/leaf-link/> を無料アプリ「Bluefy」で開く。CarPlay につないだときに自動で開くこともできる
- 受け口: 自分の Google アカウントの Apps Script（[gas/Code.js](gas/Code.js)）。値と位置はそこだけに保存され、作者には届かない
- 車に送るのは読み取りの診断要求だけ（サービス 0x21・0x22）。書き換えや故障コードの消去はしない。ハンドル角はシフト P で止まっているときだけ読む。車が OFF になったら問い合わせをやめる

## 読める値

残量（SOC）、出力（kW・回生はマイナス）、電流、車速、シフト、電池の劣化（SOH・Hx・容量）、電池温度（センサーごと）、セル電圧（最小・最大・差）、総電圧、12V バッテリーの電圧と電流、走行距離、航続可能距離、急速・普通充電の回数、タイヤ空気圧（センサーがある車）、位置。受け口が走行ごと・今日の集計（距離・残量の減り・最高速度・最大出力・最大回生など）をして、Muse には計算済みの文章を返す。

## ファイル

- [index.html](index.html)・[app.js](app.js): ページ（読み続ける・つなぎ直す・送る・はじめての設定）
- [obd.js](obd.js): アダプタ（ELM327 互換・BLE）とのやりとり。FFF0・FFE0・Vgate（18F0／E7810A71）・Kiwi 3 などの窓口に対応
- [leaf_decode.js](leaf_decode.js): 応答の解読
- [guide.html](guide.html): 始め方
- [gas/Code.js](gas/Code.js)・[gas/appsscript.json](gas/appsscript.json): 受け口
- [test/](test/): 試験。`node test/test_leaf_decode.js`、`node gas/test_code.js`、`node test/test_page.js`（headless の Chrome と、実車の応答の記録で答えるアダプタの模型で通しで試す。npm のパッケージは使わない）

自分の GitHub Pages で動かすときは、[gas/Code.js](gas/Code.js) の `PAGE_URL` を自分のページの URL に変える。

## 注意

- 運転中は iPhone を操作しない・画面を見続けない（道路交通法 第 71 条 第 5 号の 5）
- 技適マークのある BLE アダプタを使う。挿したままだと 12V バッテリーを少し使うので、長く乗らないときや点検に出すときは抜く
- 後から付けた機器が原因の不具合は、メーカーの保証の対象にならないことがある
- 日産・Apple・Meta・PNN Soft（Bluefy）とは関係のない個人の道具。各社の名前は各社の商標

## ライセンス

[MIT](LICENSE)（[日本語の参考訳](https://licenses.opensource.jp/MIT/MIT.html)）。無保証。使って起きたことについて、作者は法令で認められる範囲で責任を負わない。解読の位置と換算の出典は [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)。

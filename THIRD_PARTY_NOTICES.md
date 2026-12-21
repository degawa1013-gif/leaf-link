# 出典と第三者の表示

このリポジトリのコードは、どれもここで書いたもの（他のプロジェクトのコードをそのまま写してはいない）。応答の中のどの位置をどう換算するか（事実）は、次を参考にした。

## Open Vehicle Monitoring System 3（MIT）

LBC（0x79B）の 21 01・21 02・21 04・21 61、VCM（0x797）の 22 1203・22 1205・22 1183 などの位置と換算は、OVMS v3 の `vehicle/OVMS.V3/components/vehicle_nissanleaf`（commit 9da37c4）に合わせている。

<https://github.com/openvehicles/Open-Vehicle-Monitoring-System-3>

```
Copyright (C) 2011       Michael Stegen / Stegen Electronics
Copyright (C) 2011-2017  Mark Webb-Johnson
Copyright (C) 2011       Sonny Chen @ EPRO/DX
Copyright (C) 2017       Tom Parker

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in
all copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

## 事実だけを参考にしたもの（コード・文章・表は写していない）

- 2101 の電流（2 番目のセンサー・1/1024 A）と総電圧の位置、電流の向き（生の値は電池に入る向きが正）: OBDb の Nissan Leaf の実測データ（CC BY-SA 4.0）、canair の ZE1 の記録（MIT）、Ha-Kake の資料、WiCAN の ZE1 の設定
- VCM の 22 1103・1156・121A、メーターの 22 0E01・0E25〜0E28・0E2E、ABS の 22 1208: 「Nissan Leaf 2018」の問い合わせ一覧（PDF）、OVMS issue #323、dalathegreat/leaf_can_bus_messages（GPL-3.0。ファイルは使っていない）、LeafSpy のヘルプ（ページの参照だけ）
- ELM327 の振る舞い: Elm Electronics の ELM327 データシート
- このリポジトリの実車の応答の記録（[fixtures/ze1_on.json](fixtures/ze1_on.json)）は作者の車のもの（車台番号は含まない）

# M5 StopWatch

M5Stack StopWatch（C152）を、[Xcratch](https://xcratch.github.io/) の傾きコントローラーとして使うための拡張機能です。
StopWatch を傾けると、その傾きやボタン操作が Scratch 側に送られます。iRobot Root などのロボットを傾きで操縦する用途を想定しています。

## 構成

- **StopWatch 側ファームウェア**: `firmware/stopwatch_tilt/stopwatch_tilt.ino`（Arduino スケッチ）
  - 傾き（前後・左右）、ボタン A/B、加速度、バッテリー残量を BLE で送信
  - ボタン B で現在の姿勢を水平（ゼロ点）に設定
  - Scratch 側からの振動・ゼロ点設定コマンドを受信
- **Xcratch 拡張**: `src/`（ビルド成果物は `dist/m5StopWatch.mjs`）
  - 接続は環境で自動切替: Web Bluetooth がある環境（Chrome / Edge）では Web Bluetooth、それ以外（Scrub / iPad、デスクトップ版 Scratch Link）では Scratch Link 経由
- **テストページ**: `test.html`（Xcratch を介さず Chrome から直接つないで値を確認）

## Xcratch での使い方

1. [Xcratch Editor](https://xcratch.github.io/editor) を開く
2. 「拡張機能を追加」から Extension Loader を選ぶ
3. 次の URL を入力して OK

```
https://naominix.github.io/xcx-m5-stopwatch/dist/m5StopWatch.mjs
```

4. ブロックパレット左下のオレンジ色の接続ボタン（または「StopWatchに接続する」ブロック）をクリックし、`M5StopWatch-Tilt` を選ぶ

### ブロック

- StopWatchに接続する / 接続を切る / 接続している
- 前後の傾き（度） / 左右の傾き（度）
- ボタンAが押されている / ボタンBが押されている
- 今の姿勢を水平にする / [MS] ミリ秒振動する / バッテリー残量（%）
- 加速度X / Y / Z（g）

### サンプル: 傾けて iRobot Root を操縦する

[Xcratch 用 Root 拡張](https://naominix.github.io/xcx-irobot-root/irobotRoot.mjs) と組み合わせる例です。
ボタン A を押している間だけ Root が動き、離すと止まります。数値は初期値で、感度は実機で調整してください。向きは実機確認済みで、前に倒すと前進するよう `前進` は前後の傾きの符号を反転し、`旋回` は左右の傾きそのままです。

変数 `前進` `旋回` `左` `右` を用意し、次の流れを「ずっと」ループで回します。

1. `ボタンAが押されている` でないときは `左モーター [0] 右モーター [0]` にして 0.05 秒待つ
2. `前進` を `前後の傾き（度） × -1` に、`旋回` を `左右の傾き（度）` にする
3. 不感帯: `前進` の絶対値が 5 未満なら 0、`旋回` の絶対値が 5 未満なら 0
4. `左` を `前進 + 旋回`、`右` を `前進 - 旋回` にする
5. 上限: `左` / `右` をそれぞれ -40〜40 の範囲に収める（超えたら 40 / -40 にする）
6. `左モーター [左] 右モーター [右]` を実行して 0.05 秒待つ

操縦を始める前に、持ちやすい姿勢でボタン B を押してゼロ点を設定してください。

## ファームウェアの書き込み

Arduino IDE 2.x で `firmware/stopwatch_tilt/stopwatch_tilt.ino` を開き、次の環境で書き込みます（実機確認済みの組み合わせ）。

- ボードパッケージ: M5Stack 3.3.10、ボード選択 `M5StopWatch`
- PSRAM: **OPI**（必須。無効だと画面が点灯しません）
- ライブラリ: **M5Unified 0.2.19 / M5GFX 0.2.26**
  - M5Unified 0.3.1 / M5GFX 0.3.1 の組み合わせでは、画面が黒いまま・点灯が大幅に遅れる現象を実機で確認しています

電源ボタン操作: 1回押しで電源オン／リセット、2回押しで電源オフ、USB-C 接続中に約2秒長押し（緑LED点灯）でダウンロードモード。

## 開発

```sh
npm install
npm run build   # dist/m5StopWatch.mjs を生成
npm test
```

GitHub Pages は main ブランチのルートを公開しています。`dist/` を更新したらコミットして push してください。

## ライセンス

MIT

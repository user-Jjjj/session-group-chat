// session-group-chat · live STT helper（即時語音轉錄；dictation 模式：一段講完自動定稿，但唔停錄音）
//
// 用法：live-stt [locale]（預設 zh-HK）
// stdout：一行一個 JSON
//   {"ready":true,"locale":"zh-HK","onDevice":false}          開始收音
//   {"text":"…","final":false,"segment":0}                     partial（邊講邊出，屬第 N 段）
//   {"text":"…","final":true,"segment":true,"index":0}         第 N 段定稿（SFSpeech isFinal 或靜音 1.5 秒；之後即刻開下一段，繼續聽）
//   {"done":true}                                              收工（stop 之後，exit 0）
//   {"error":"…","message":"…"}                                失敗（exit 1）
// stdin：一行 "stop" → 收咗當前那段 → done → exit 0；stdin EOF（parent 冇咗）當 stop
// 環境變數（tuning）：GROUP_CHAT_STT_SILENCE_RMS（預設 0.012）、GROUP_CHAT_STT_SILENCE_SEC（預設 1.5）
// 權限（macOS TCC）：Speech Recognition（SFSpeechRecognizer.requestAuthorization）
//                   ＋ 麥克風（AVCaptureDevice.requestAccess）——會問用家；通常由宿主 app（Hana）代答。

import AVFoundation
import Foundation
import Speech

let localeId: String = {
  let a = CommandLine.arguments
  if a.count > 1, !a[1].isEmpty { return a[1] }
  return "zh-HK"
}()

func envDouble(_ key: String, _ fallback: Double) -> Double {
  if let raw = ProcessInfo.processInfo.environment[key], let v = Double(raw), v > 0 { return v }
  return fallback
}

let silenceRms = Float(envDouble("GROUP_CHAT_STT_SILENCE_RMS", 0.012))
let silenceSecondsLimit = envDouble("GROUP_CHAT_STT_SILENCE_SEC", 1.5)

let emitLock = NSLock()
func emit(_ obj: [String: Any]) {
  guard let data = try? JSONSerialization.data(withJSONObject: obj, options: []),
        let text = String(data: data, encoding: .utf8) else { return }
  let line = (text + "\n").data(using: .utf8)!
  emitLock.lock()
  FileHandle.standardOutput.write(line)
  emitLock.unlock()
}

let stateLock = NSLock()
let workQueue = DispatchQueue(label: "session-group-chat.live-stt.work")

let audioEngine = AVAudioEngine()
var recognizer: SFSpeechRecognizer?
var currentRequest: SFSpeechAudioBufferRecognitionRequest?
var currentTask: SFSpeechRecognitionTask?
var currentSegmentId = 0
var segments: [String] = [] // 已定稿嘅段
var partialText = "" // 當前段最新 partial
var segmentEnding = false // 已叫 endAudio，等 final
var silenceSeconds = 0.0 // 連續靜音秒數（當前段）
var stopping = false
var finished = false

func fail(_ code: String, _ message: String) -> Never {
  emit(["error": code, "message": message])
  exit(1)
}

func speechAuthorized() -> SFSpeechRecognizerAuthorizationStatus {
  var status: SFSpeechRecognizerAuthorizationStatus = .notDetermined
  let sem = DispatchSemaphore(value: 0)
  SFSpeechRecognizer.requestAuthorization { s in
    status = s
    sem.signal()
  }
  _ = sem.wait(timeout: .now() + 90)
  return status
}

func micAuthorized() -> Bool {
  switch AVCaptureDevice.authorizationStatus(for: .audio) {
  case .authorized:
    return true
  case .notDetermined:
    var granted = false
    let sem = DispatchSemaphore(value: 0)
    AVCaptureDevice.requestAccess(for: .audio) { ok in
      granted = ok
      sem.signal()
    }
    _ = sem.wait(timeout: .now() + 90)
    return granted
  default:
    return false
  }
}

func rmsOf(_ buffer: AVAudioPCMBuffer) -> Float {
  guard let data = buffer.floatChannelData else { return 0 }
  let frames = Int(buffer.frameLength)
  if frames <= 0 { return 0 }
  let ch = data[0]
  var sum: Float = 0
  var i = 0
  while i < frames {
    let v = ch[i]
    sum += v * v
    i += 1
  }
  return (sum / Float(frames)).squareRoot()
}

/// 第 seg 段定稿：記入 segments → 出 segment final → 如果 stop 咗就 done + exit；否則即刻開下一段（同一條 audioEngine 繼續收音）
func finalizeSegment(_ rawText: String, seg: Int) {
  let text = rawText.trimmingCharacters(in: .whitespacesAndNewlines)
  stateLock.lock()
  if seg != currentSegmentId || finished {
    stateLock.unlock()
    return
  }
  let isStopping = stopping
  if !text.isEmpty { segments.append(text) }
  partialText = ""
  segmentEnding = false
  silenceSeconds = 0
  currentSegmentId += 1
  let oldTask = currentTask
  currentTask = nil
  currentRequest = nil
  if isStopping { finished = true }
  stateLock.unlock()
  if !text.isEmpty {
    emit(["text": text, "final": true, "segment": true, "index": seg])
  }
  if isStopping {
    emit(["done": true])
    exit(0)
  }
  if let t = oldTask { t.cancel() }
  _ = startSegment()
}

/// 開新一段 recognitionTask（新 request；audioEngine 唔停，tap 照 append 去新 request）
@discardableResult
func startSegment() -> Bool {
  guard let rec = recognizer else { return false }
  let req = SFSpeechAudioBufferRecognitionRequest()
  req.shouldReportPartialResults = true
  req.taskHint = .dictation
  if #available(macOS 13.0, *) { req.addsPunctuation = true }
  stateLock.lock()
  let seg = currentSegmentId
  currentRequest = req
  segmentEnding = false
  partialText = ""
  silenceSeconds = 0
  stateLock.unlock()

  let task = rec.recognitionTask(with: req) { result, error in
    if let r = result {
      let text = r.bestTranscription.formattedString
      stateLock.lock()
      if seg != currentSegmentId || finished {
        stateLock.unlock()
        return
      }
      if r.isFinal {
        stateLock.unlock()
        finalizeSegment(text, seg: seg)
        return
      }
      partialText = text
      stateLock.unlock()
      emit(["text": text, "final": false, "segment": seg])
    }
    if let e = error {
      stateLock.lock()
      if seg != currentSegmentId || finished {
        stateLock.unlock()
        return
      }
      let cur = partialText
      let wasStopping = stopping
      let wasEnding = segmentEnding
      stateLock.unlock()
      if !cur.isEmpty || wasStopping || wasEnding {
        // 停止／靜音 endAudio 之後 SFSpeech 有時用 error 收尾（例："No speech detected"）——當 final 處理
        finalizeSegment(cur, seg: seg)
      } else {
        stateLock.lock()
        if seg == currentSegmentId { finished = true }
        stateLock.unlock()
        emit(["error": "recognition", "message": e.localizedDescription, "text": "", "final": true])
        exit(1)
      }
    }
  }

  stateLock.lock()
  if seg == currentSegmentId && !finished {
    currentTask = task
    stateLock.unlock()
    return true
  }
  stateLock.unlock()
  task.cancel()
  return true
}

/// 叫當前段收尾（靜音觸發）：endAudio → 等 SFSpeech final（3 秒唔到就用 partial 砌 final）
func requestSegmentEnd() {
  stateLock.lock()
  if finished || stopping || segmentEnding {
    stateLock.unlock()
    return
  }
  guard let req = currentRequest, !partialText.isEmpty else {
    stateLock.unlock()
    return
  }
  segmentEnding = true
  let seg = currentSegmentId
  stateLock.unlock()
  req.endAudio()
  workQueue.asyncAfter(deadline: .now() + 3.0) {
    stateLock.lock()
    let same = seg == currentSegmentId
    let ending = segmentEnding
    let cur = partialText
    stateLock.unlock()
    if same && ending {
      finalizeSegment(cur, seg: seg)
    }
  }
}

func stopAudio() {
  stateLock.lock()
  if stopping {
    stateLock.unlock()
    return
  }
  stopping = true
  let req = currentRequest
  let wasEnding = segmentEnding
  let alreadyFinished = finished
  stateLock.unlock()
  if alreadyFinished { exit(0) }
  workQueue.async {
    if let req = req, !wasEnding {
      req.endAudio() // 當前段收尾 → finalizeSegment 見 stopping → segment final + done → exit(0)
    }
    // 保險：2.5 秒內冇 done → 自己收（用最後 partial）
    workQueue.asyncAfter(deadline: .now() + 2.5) {
      stateLock.lock()
      let done = finished
      let cur = partialText
      let curSeg = currentSegmentId
      if !done {
        finished = true
        if !cur.isEmpty {
          segments.append(cur)
          partialText = ""
        }
      }
      stateLock.unlock()
      if !done {
        if !cur.isEmpty {
          emit(["text": cur, "final": true, "segment": true, "index": curSeg])
        }
        emit(["done": true])
        exit(0)
      }
    }
  }
}

func run() -> Never {
  if ProcessInfo.processInfo.environment["GROUP_CHAT_LIVE_STT_SELFTEST"] == "1" {
    // 編譯／協議自檢：唔開 mic、唔問權限
    emit(["ready": true, "locale": localeId, "onDevice": false, "selftest": true])
    while let line = readLine(strippingNewline: true) {
      if line.trimmingCharacters(in: .whitespacesAndNewlines).lowercased() == "stop" {
        emit(["done": true])
        exit(0)
      }
    }
    emit(["done": true])
    exit(0)
  }

  // 1) 語音辨識權限
  var speechStatus = SFSpeechRecognizer.authorizationStatus()
  if speechStatus == .notDetermined { speechStatus = speechAuthorized() }
  if speechStatus != .authorized {
    fail("speech_denied", "Speech Recognition 未獲授權（status=\(speechStatus.rawValue)）")
  }
  // 2) 麥克風權限
  if !micAuthorized() {
    fail("mic_denied", "麥克風未獲授權")
  }
  // 3) recognizer
  guard let rec = SFSpeechRecognizer(locale: Locale(identifier: localeId)) else {
    fail("recognizer_unavailable", "冇 \(localeId) 嘅 SFSpeechRecognizer")
  }
  guard rec.isAvailable else {
    fail("recognizer_unavailable", "\(localeId) 辨識暫時不可用（網絡／語言包）")
  }
  recognizer = rec

  // 4) 收音（成個 session 一條 AVAudioEngine；tap append 去 currentRequest）
  let input = audioEngine.inputNode
  let format = input.outputFormat(forBus: 0)
  if format.sampleRate <= 0 || format.channelCount == 0 {
    fail("no_input_device", "搵唔到麥克風輸入")
  }
  let sampleRate = format.sampleRate
  let tapBlock: AVAudioNodeTapBlock = { buffer, _ in
    stateLock.lock()
    let req = currentRequest
    let segId = currentSegmentId
    stateLock.unlock()
    req?.append(buffer)
    let rms = rmsOf(buffer)
    stateLock.lock()
    if segId != currentSegmentId || finished {
      stateLock.unlock()
      return
    }
    if rms < silenceRms {
      silenceSeconds += Double(buffer.frameLength) / sampleRate
    } else {
      silenceSeconds = 0
    }
    let shouldEnd = !stopping && !segmentEnding && silenceSeconds >= silenceSecondsLimit && !partialText.isEmpty
    stateLock.unlock()
    if shouldEnd {
      workQueue.async { requestSegmentEnd() }
    }
  }
  input.installTap(onBus: 0, bufferSize: 1024, format: format, block: tapBlock)
  audioEngine.prepare()
  do {
    try audioEngine.start()
  } catch {
    fail("audio_engine", "AVAudioEngine 開唔到：\(error.localizedDescription)")
  }

  // 5) 第一段
  _ = startSegment()

  // 6) ready
  emit(["ready": true, "locale": localeId, "onDevice": rec.supportsOnDeviceRecognition])

  // 7) stdin：stop → 收尾；EOF（parent 冇咗）→ 當 stop
  DispatchQueue.global(qos: .utility).async {
    while let line = readLine(strippingNewline: true) {
      let cmd = line.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
      if cmd == "stop" {
        stopAudio()
        return
      }
    }
    stopAudio()
  }

  // 主線程喺 dispatchMain() 排 main queue（權限 callback 等）；呢個 thread 就一直等 exit
  let forever = DispatchSemaphore(value: 0)
  forever.wait()
  exit(0)
}

DispatchQueue.global(qos: .userInitiated).async {
  run()
}
dispatchMain()

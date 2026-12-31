ObjC.import('Foundation')
ObjC.import('Speech')

function run(argv) {
  const path = argv[0]
  const localeId = argv[1] || 'zh-HK'
  let state = 'auth'
  let message = ''

  $.SFSpeechRecognizer.requestAuthorization(function (status) {
    const code = Number(status) === 3 ? 3 : Number(status.js !== undefined ? status.js : status)
    if (code !== 3) {
      state = 'denied'
      message = 'authStatus=' + status
      return
    }
    state = 'run'
    const locale = $.NSLocale.localeWithLocaleIdentifier(localeId)
    const rec = $.SFSpeechRecognizer.alloc.initWithLocale(locale)
    if (!rec || rec.isNil()) {
      state = 'no-recognizer'
      return
    }
    console.log('available=' + rec.isAvailable + ' onDevice=' + rec.supportsOnDeviceRecognition)
    const req = $.SFSpeechURLRecognitionRequest.alloc.initWithURL($.NSURL.fileURLWithPath(path))
    req.shouldReportPartialResults = false
    rec.recognitionTaskWithRequestResultHandler(req, function (result, error) {
      if (error && !error.isNil()) {
        state = 'error'
        message = error.localizedDescription.js
        return
      }
      if (result && !result.isNil() && result.isFinal) {
        state = 'done'
        message = result.bestTranscription.formattedString.js
      }
    })
  })

  const deadline = Date.now() + 60000
  while ((state === 'auth' || state === 'run') && Date.now() < deadline) {
    $.NSRunLoop.currentRunLoop.runModeBeforeDate($.NSDefaultRunLoopMode, $.NSDate.dateWithTimeIntervalSinceNow(0.5))
    if (state === 'auth') { /* still waiting */ }
  }
  console.log('state=' + state)
  if (message) console.log('TEXT: ' + message)
}

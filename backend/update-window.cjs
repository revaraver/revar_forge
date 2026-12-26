'use strict'
// Only the main window launched by an installer needs a visibility receipt.
module.exports=function updateWindow(w,confirm){
  let ready=false,mounted=false,shown=false,closed=false
  function check(){
    if(closed||w.isDestroyed()||w.isMinimized()||!w.isVisible())return
    shown=true
    if(!ready||!mounted||!confirm)return
    w.off('show',check)
    w.off('restore',check)
    confirm()
    confirm=undefined
  }
  function show(){
    if(closed||shown||w.isDestroyed()||w.isMinimized())return
    if(!w.isVisible())w.show()
    check()
  }
  w.on('show',check)
  w.on('restore',check)
  w.once('close',()=>{closed=true})
  w.once('ready-to-show',()=>{
    ready=true
    if(shown)return check()
    show()
    // Older helpers set STARTF_USESHOWWINDOW with SW_HIDE. Windows can ignore
    // the first show. Retry once on the next turn, never after a real showing.
    if(!shown&&!closed)setImmediate(show)
  })
  return ()=>{mounted=true;check()}
}

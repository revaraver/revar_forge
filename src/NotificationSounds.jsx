import React, { useState } from 'react'
import { Volume2 } from 'lucide-react'
import { soundEvents, soundOptions, tones } from '../backend/notification-sounds.mjs'

const notes = { tone:[660], drop:[440], rise:[523,784], fall:[659,494] }
const oldVolume = () => Math.min(100,Math.max(0,Math.round(Number(localStorage.getItem('forge.volume'))||45)))
export function playTone({tone='tone',volume=oldVolume()}={}) {
  if (!notes[tone] || !volume) return
  const context = new AudioContext()
  notes[tone].forEach((frequency,index,list)=>{
    const oscillator=context.createOscillator(), gain=context.createGain(), start=context.currentTime+index*.14
    oscillator.frequency.setValueAtTime(frequency,start)
    if(tone==='drop')oscillator.frequency.exponentialRampToValueAtTime(330,start+.18)
    gain.gain.setValueAtTime(0,start)
    gain.gain.linearRampToValueAtTime(volume/1000,start+.009)
    gain.gain.exponentialRampToValueAtTime(.0001,start+.26)
    oscillator.connect(gain).connect(context.destination)
    if(index===list.length-1)oscillator.onended=()=>context.close()
    oscillator.start(start); oscillator.stop(start+.27)
  })
}

function SoundRow({name,setting,save,toast,Row,Toggle}) {
  const [draft,setDraft]=useState(null)
  const volume=draft ?? setting.volume
  const update=patch=>save({...setting,...patch})
  const system=setting.tone==='system'
  const preview=()=>window.forge.call('previewSound',{...setting,volume,enabled:true}).catch(toast)
  return <Row name={name} desc={system?'音量由 Windows 控制':undefined}>
    <div className="pf-sound">
      <Toggle label={name} value={setting.enabled} change={enabled=>update({enabled})}/>
      <select aria-label={name+'音色'} value={setting.tone} onChange={e=>update({tone:e.target.value})}>
        {Object.entries(tones).map(([id,label])=><option key={id} value={id}>{label}</option>)}
      </select>
      {!system && <><input type="range" aria-label={name+'音量'} min="0" max="100" value={volume}
        onChange={e=>{const next=e.target.valueAsNumber;if(e.target.matches(':active'))setDraft(next);else update({volume:next})}}
        onPointerDown={e=>e.currentTarget.setPointerCapture(e.pointerId)}
        onLostPointerCapture={e=>{if(draft!==null){update({volume:e.currentTarget.valueAsNumber});setDraft(null)}}}/>
        <output>{volume}%</output></>}
      <button type="button" className="minor" aria-label={'试听'+name} onClick={preview}><Volume2/>试听</button>
    </div>
  </Row>
}
export default function NotificationSounds({options,change,...props}) {
  const settings=soundOptions(options,oldVolume())
  return <>
    <h3>提示音</h3>
    <p>二级报告由一级接收。等待操作用于确认、选择和填写等请求。关闭提醒后仍可试听。</p>
    {Object.entries(soundEvents).map(([key,name])=><SoundRow key={key} {...props} name={name} setting={settings[key]}
      save={value=>change('sounds',{...settings,[key]:value})}/>)}
  </>
}

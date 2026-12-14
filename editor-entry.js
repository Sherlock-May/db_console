import {basicSetup, EditorView} from 'codemirror'
import {Compartment, Prec} from '@codemirror/state'
import {keymap} from '@codemirror/view'
import {sql, MySQL} from '@codemirror/lang-sql'
import {oneDark} from '@codemirror/theme-one-dark'
import {format} from 'sql-formatter'

window.sqlEditor=(parent,run,value)=>{
  const lang=new Compartment(), theme=new Compartment()
  const colors=()=>document.documentElement.dataset.theme==='dark'?oneDark:[]
  const editor=new EditorView({parent,doc:value,extensions:[
    basicSetup,lang.of(sql({dialect:MySQL})),theme.of(colors()),EditorView.lineWrapping,
    Prec.highest(keymap.of([{key:'Mod-Enter',run:()=>{run();return true}}]))
  ]})
  const observer=new MutationObserver(()=>editor.dispatch({effects:theme.reconfigure(colors())}))
  observer.observe(document.documentElement,{attributes:true,attributeFilter:['data-theme']})
  const set=text=>editor.dispatch({changes:{from:0,to:editor.state.doc.length,insert:text}})
  return {
    text:()=>editor.state.doc.toString(),
    selected:()=>editor.state.sliceDoc(editor.state.selection.main.from,editor.state.selection.main.to)||editor.state.doc.toString(),
    format:()=>set(format(editor.state.doc.toString(),{language:'mysql',keywordCase:'upper'})),
    schema:(schema,defaultSchema)=>editor.dispatch({effects:lang.reconfigure(sql({dialect:MySQL,schema,defaultSchema}))}),
    set, destroy(){observer.disconnect();editor.destroy()}
  }
}

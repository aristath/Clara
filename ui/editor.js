import { basicSetup, EditorView } from 'codemirror';
import { json } from '@codemirror/lang-json';
import { markdown } from '@codemirror/lang-markdown';
import { javascript } from '@codemirror/lang-javascript';
import { parseDocument } from 'yaml';

export function moduleHeader(header, section) {
  const parts=header?.match(/^( {0,3}---[^\r\n]*\r?\n)([\s\S]*?)( {0,3}---[^\r\n]*(?:\r?\n|$))$/);
  const document=parseDocument(parts?.[2]??'');
  document.set('module',section.id);document.set('description',section.description);document.set('always_load',section.always);
  return (parts?.[1]??'---\n')+String(document)+(parts?.[3]??'---\n');
}

export function codeEditor(parent, language='json', text='', changed=()=>{}) {
  const view=new EditorView({parent,doc:text,extensions:[basicSetup,
    language==='json'?json():language==='markdown'?markdown():javascript({typescript:language==='typescript'}),
    EditorView.lineWrapping,EditorView.updateListener.of(update=>{if(update.docChanged)changed(view.state.doc.toString());}),
    EditorView.theme({'&':{backgroundColor:'#101114',color:'#e8e9eb',fontSize:'.875rem'},'.cm-content':{fontFamily:'ui-monospace,monospace',padding:'.5rem 0',minHeight:'12rem'},'.cm-gutters':{backgroundColor:'#16181c',color:'#9399a3',border:'none'},'.cm-cursor':{borderLeftColor:'#e8e9eb'},'&.cm-focused .cm-selectionBackground,.cm-selectionBackground':{backgroundColor:'#303b50'},'.cm-scroller':{overflow:'auto',maxHeight:'65dvh'}} ,{dark:true})]});
  return {get value(){return view.state.doc.toString();},set value(text){if(text!==view.state.doc.toString())view.dispatch({changes:{from:0,to:view.state.doc.length,insert:text}});},destroy(){view.destroy();}};
}

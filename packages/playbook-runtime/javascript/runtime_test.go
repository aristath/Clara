package javascript

import (
	"context"
	"errors"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"reflect"
	"sort"
	"strings"
	"sync"
	"syscall"
	"testing"
	"time"

	process "github.com/aristath/go-process-runtime"
	"github.com/aristath/go-storage/jsonvalue"
)

func TestMain(m *testing.M) {
	if len(os.Args) > 2 && os.Args[1] == "--child" {
		if process.Child() != nil {
			os.Exit(1)
		}
		os.Exit(0)
	}
	os.Exit(m.Run())
}

func script(t *testing.T, source string, files map[string]string) Options {
	t.Helper()
	root := t.TempDir()
	for name, content := range files {
		path := filepath.Join(root, name)
		if err := os.MkdirAll(filepath.Dir(path), 0o700); err != nil {
			t.Fatal(err)
		}
		if err := os.WriteFile(path, []byte(content), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	filename := filepath.Join(root, "playbook.js")
	if err := os.WriteFile(filename, []byte(source), 0o600); err != nil {
		t.Fatal(err)
	}
	return Options{Filename: filename, CWD: root, Env: map[string]string{"INPUT": "before"}, Spawn: testSpawn}
}

func testSpawn(ctx context.Context, command process.Command) (process.Output, error) {
	controls := make(chan process.Control, 1)
	return process.Run(ctx, command, controls, func(event process.Event) bool {
		if event.Type == "started" {
			controls <- process.Control{Type: "admit"}
		}
		return true
	})
}

func TestWorkflowSyntaxModulesAndGlobals(t *testing.T) {
	options := script(t, `
	const a=require('./state.cjs'), b=require('./state.cjs');
	console.log(a===b,module.exports===exports,Buffer.from('hi').toString('base64'));
	const value={};value.n??=2;
	console.log(JSON.stringify([value?.n,Object.hasOwn(value,'n'),[1,2].at(-1)]));
	await new Promise(resolve=>setTimeout(resolve,1));
	console.log(JSON.parse('"\\uD800"').charCodeAt(0).toString(16));
	console.log(new URL('child.json','file:///tmp/module/files.mjs').pathname);
	const object=JSON.parse('{"__proto__":{"safe":true}}');
	console.log(Object.hasOwn(object,'__proto__'),Object.getPrototypeOf(object)===Object.prototype);
	`, map[string]string{"state.cjs": "module.exports={value:1}"})
	var logs strings.Builder
	options.Output = func(_, text string) { logs.WriteString(text) }
	if err := Run(context.Background(), options); err != nil {
		t.Fatal(err)
	}
	want := "true true aGk=\n[2,true,2]\nd800\n/tmp/module/child.json\ntrue true\n"
	if logs.String() != want {
		t.Fatalf("%q, want %q", logs.String(), want)
	}
}

func TestESMHelperUsesSiblingURLAndWorkingDirectory(t *testing.T) {
	options := script(t, "", map[string]string{
		"helper.mjs": `import {readFileSync,writeFileSync} from 'node:fs'; import {createHash} from 'node:crypto';
		const source=readFileSync(new URL('./value.json',import.meta.url),'utf8');
		writeFileSync('result.txt',source);
		process.stdout.write(JSON.stringify([JSON.parse(source).message,createHash('sha256').update('hi').digest('hex')]));`,
		"value.json": `{"message":"Καλημέρα"}`,
	})
	options.Filename = filepath.Join(options.CWD, "helper.mjs")
	options.Module = true
	var out strings.Builder
	options.Output = func(_, text string) { out.WriteString(text) }
	if err := Run(context.Background(), options); err != nil {
		t.Fatal(err)
	}
	want := `["Καλημέρα","8f434346648f6b96df89dda901c5176b10a6d83961dd3c1ac88b59b2dc327aa4"]`
	if out.String() != want {
		t.Fatal(out.String())
	}
	data, err := os.ReadFile(filepath.Join(options.CWD, "result.txt"))
	if err != nil || string(data) != `{"message":"Καλημέρα"}` {
		t.Fatal(string(data), err)
	}
}

func TestPlaybookDefinitionDirectoryAndApplicationCWDStaySeparate(t *testing.T) {
	options := script(t, "", map[string]string{
		"nested/body.js":     `console.log(__dirname===playbook.dir,process.cwd()===playbook.appRoot,require('./sibling.cjs').value,require('node:fs').readFileSync('app.txt','utf8'))`,
		"nested/sibling.cjs": `module.exports={value:'sibling'}`,
		"app/app.txt":        "application file",
	})
	definition := options.CWD
	options.Directory = definition
	options.Filename = filepath.Join(definition, "nested/body.js")
	options.CWD = filepath.Join(definition, "app")
	options.Playbook = jsonvalue.New("dir", definition, "appRoot", options.CWD)
	var out strings.Builder
	options.Output = func(_, text string) { out.WriteString(text) }
	if err := Run(context.Background(), options); err != nil {
		t.Fatal(err)
	}
	if out.String() != "true true sibling application file\n" {
		t.Fatal(out.String())
	}
}

func TestCallIDsEnvironmentUndefinedAndContext(t *testing.T) {
	options := script(t, `
	process.env.INPUT='after';
	const context={a:'literal',b:{toJSON(){return {actual:3}}},c:undefined,toJSON(){return 'must not replace entries'}};
	const results=await Promise.all([prompt('one.md',{reasoningEffort:undefined,context}),tool('two',{value:3})]);
	await finish({ok:true,text:results.join(','),toJSON(){return {ok:true,text:'custom result'}}});
	`, nil)
	var lock sync.Mutex
	type prepared struct {
		Call
		Arguments
	}
	var calls []prepared
	options.Callback = func(ctx context.Context, call Call) (any, error) {
		args, err := call.Prepare(ctx)
		if err != nil {
			return nil, err
		}
		lock.Lock()
		calls = append(calls, prepared{call, args})
		lock.Unlock()
		if call.ID == "call:0" {
			time.Sleep(5 * time.Millisecond)
			return "one", nil
		}
		return "two", nil
	}
	if err := Run(context.Background(), options); err != nil {
		t.Fatal(err)
	}
	sort.Slice(calls, func(i, j int) bool { return calls[i].ID < calls[j].ID })
	if len(calls) != 3 {
		t.Fatal(calls)
	}
	if calls[0].Method != "prompt" || calls[1].Method != "tool" || calls[2].Method != "finish" {
		t.Fatal(calls)
	}
	for _, call := range calls {
		if call.Env["INPUT"] != "after" {
			t.Fatal(call.Env)
		}
	}
	if !reflect.DeepEqual(calls[0].Missing, [][]any{{float64(1), "reasoningEffort"}}) {
		t.Fatal(calls[0].Missing)
	}
	context := calls[0].Context
	if len(context) != 4 || *context[0].Value != "literal" || *context[1].Value != `{"actual":3}` || context[2].Value != nil || context[3].Value != nil {
		t.Fatal(context)
	}
	if string(jsonvalue.Encode(calls[2].Args[0])) != `{"ok":true,"text":"custom result"}` {
		t.Fatal(calls[2])
	}
}

func TestCachedHelperNeverMaterializesArguments(t *testing.T) {
	options := script(t, `
	const options={get context(){throw new Error('must not read cached context')}};
	const result=await prompt('already-saved.md',options);
	console.log(result);
	`, nil)
	var out strings.Builder
	options.Output = func(_, text string) { out.WriteString(text) }
	options.Callback = func(_ context.Context, call Call) (any, error) {
		if call.ID != "call:0" || call.Method != "prompt" {
			t.Error(call)
		}
		return "saved result", nil
	}
	if err := Run(context.Background(), options); err != nil {
		t.Fatal(err)
	}
	if out.String() != "saved result\n" {
		t.Fatal(out.String())
	}
}

func TestRejectionAndExitValues(t *testing.T) {
	for _, source := range []string{`throw undefined`, `throw null`, `throw {__claraExit:true,code:0}`} {
		if err := Run(context.Background(), script(t, source, nil)); err == nil {
			t.Fatal("rejection treated as success", source)
		}
	}
	if err := Run(context.Background(), script(t, `process.exit(0);throw new Error('unreachable')`, nil)); err != nil {
		t.Fatal(err)
	}
	var exit *ExitError
	err := Run(context.Background(), script(t, `process.exit('7')`, nil))
	if !errors.As(err, &exit) || exit.Code != 7 {
		t.Fatal(err)
	}
}

func TestFileErrorsRetainCodesAndHelpersDoNotReceivePlaybookGlobals(t *testing.T) {
	options := script(t, "", map[string]string{"helper.mjs": `
	import {readFileSync} from 'node:fs';
	try{readFileSync('missing.txt','utf8')}catch(error){console.log(error.code,error.syscall,typeof error.path)}
	console.log(typeof playbook,typeof prompt,typeof tool,typeof finish);
	`})
	options.Filename = filepath.Join(options.CWD, "helper.mjs")
	options.Module = true
	var out strings.Builder
	options.Output = func(_, text string) { out.WriteString(text) }
	if err := Run(context.Background(), options); err != nil {
		t.Fatal(err)
	}
	if out.String() != "ENOENT open string\nundefined undefined undefined undefined\n" {
		t.Fatal(out.String())
	}
}

func TestInjectedHelpersAreLexicalAndNativeValuesSurviveChangedIntrinsics(t *testing.T) {
	options := script(t, `
	const imported=require('./scope.cjs');
	console.log(typeof prompt,imported.prompt,imported.playbook,typeof globalThis.tool);
	Object.defineProperty=undefined;
	console.log((await tool('result')).ok,JSON.stringify(JSON.parse('{"a":[1]}',(key,value)=>value)));
	`, map[string]string{"scope.cjs": `module.exports={prompt:typeof prompt,playbook:typeof playbook}`})
	var out strings.Builder
	options.Output = func(_, text string) { out.WriteString(text) }
	options.Callback = func(ctx context.Context, call Call) (any, error) {
		_, err := call.Prepare(ctx)
		return jsonvalue.New("ok", true), err
	}
	if err := Run(context.Background(), options); err != nil {
		t.Fatal(err)
	}
	if out.String() != "function undefined undefined undefined\ntrue {\"a\":[1]}\n" {
		t.Fatal(out.String())
	}
}

func TestScriptGlobalAssignmentsCannotCrashNativeBindings(t *testing.T) {
	options := script(t, `
	const fs=require('node:fs');
	globalThis.Buffer={};Object.entries=null;globalThis.SyntaxError=null;
	Promise.prototype.then=null;
	console.log(fs.readFileSync('value.txt','utf8'),fs.readFileSync('value.txt').length);
	try{JSON.parse('{')}catch(error){console.log(error.name)}
	console.log((await tool('result')).ok);
	`, map[string]string{"value.txt": "retained"})
	var out strings.Builder
	options.Output = func(_, text string) { out.WriteString(text) }
	options.Callback = func(ctx context.Context, call Call) (any, error) {
		_, err := call.Prepare(ctx)
		return jsonvalue.New("ok", true), err
	}
	if err := Run(context.Background(), options); err != nil {
		t.Fatal(err)
	}
	if out.String() != "retained 8\nSyntaxError\ntrue\n" {
		t.Fatal(out.String())
	}
}

func TestStandaloneScriptDoesNotReadModuleExports(t *testing.T) {
	options := script(t, `const fs=require('node:fs');Object.defineProperty(module.exports,'unused',{enumerable:true,get(){fs.writeFileSync('unexpected','must not run');return 'value'}})`, nil)
	options.Module = true
	if err := Run(context.Background(), options); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(filepath.Join(options.CWD, "unexpected")); !errors.Is(err, os.ErrNotExist) {
		t.Fatal("evaluated an unused export getter", err)
	}
}

func TestCancellationInterruptsArgumentPreparationWithoutUnwindingHost(t *testing.T) {
	options := script(t, `await prompt('file.md',{get context(){console.log('preparing');while(true){}}})`, nil)
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	options.Output = func(_, text string) {
		if text == "preparing\n" {
			cancel()
		}
	}
	options.Callback = func(ctx context.Context, call Call) (any, error) { _, err := call.Prepare(ctx); return nil, err }
	if err := Run(ctx, options); !errors.Is(err, context.Canceled) {
		t.Fatal(err)
	}
}

func TestFilesystemPathsRetainSymlinkParentAndTrailingSlashMeaning(t *testing.T) {
	options := script(t, `
	const fs=require('node:fs');
	console.log(fs.readFileSync('alias/../value.txt','utf8'));
	try{fs.readFileSync('value.txt/','utf8')}catch(error){console.log(error.code)}
	console.log(require('node:path').basename('/'));
	`, map[string]string{"other/nested/keep": "", "other/value.txt": "right", "value.txt": "wrong"})
	if err := os.Symlink(filepath.Join(options.CWD, "other/nested"), filepath.Join(options.CWD, "alias")); err != nil {
		t.Fatal(err)
	}
	var out strings.Builder
	options.Output = func(_, text string) { out.WriteString(text) }
	if err := Run(context.Background(), options); err != nil {
		t.Fatal(err)
	}
	if out.String() != "right\nENOTDIR\n\n" {
		t.Fatal(out.String())
	}
}

func TestRemovalKeepsEmptyPathsAndRawDirectoryTargets(t *testing.T) {
	options := script(t, `
	const fs=require('node:fs');
	fs.rmSync('',{recursive:true,force:true});
	console.log(fs.existsSync(''));
	for(const operation of [
	 ()=>fs.readFileSync(''),
	 ()=>fs.rmSync('',{recursive:true}),
	 ()=>fs.rmSync('canary/',{recursive:true,force:true}),
	 ()=>fs.rmSync('./',{recursive:true,force:true})
	]) {try{operation()}catch(error){console.log(error.code)}}
	fs.rmSync('target/',{recursive:true,force:true});
	fs.rmSync('link/../victim',{recursive:true,force:true});
	console.log(fs.readFileSync('canary','utf8'),fs.existsSync('target'),fs.existsSync('victim'),fs.existsSync('actual/victim'));
	`, map[string]string{"canary": "keep", "target/file": "remove", "actual/deep/file": "keep", "actual/victim/file": "remove", "victim/file": "keep"})
	if err := os.Symlink(filepath.Join(options.CWD, "actual/deep"), filepath.Join(options.CWD, "link")); err != nil {
		t.Fatal(err)
	}
	var out strings.Builder
	options.Output = func(_, text string) { out.WriteString(text) }
	if err := Run(context.Background(), options); err != nil {
		t.Fatal(err)
	}
	if out.String() != "false\nENOENT\nENOENT\nENOTDIR\nEINVAL\nkeep false true false\n" {
		t.Fatal(out.String())
	}
}

func TestUnclearFileInputsPreserveExistingContentsAndRandomBoundsCannotPanic(t *testing.T) {
	options := script(t, `
	const fs=require('node:fs'),crypto=require('node:crypto');
	try{fs.writeFileSync('value.txt',null)}catch(error){console.log('kept contents')}
	try{fs.writeFileSync('value.txt',{})}catch(error){console.log('kept object out of text file')}
	try{fs.rmSync(undefined,{force:true})}catch(error){console.log('kept unnamed target')}
	console.log(fs.readFileSync('value.txt','utf8'),fs.readFileSync('undefined','utf8'));
	for(const pair of [[Infinity,-Infinity],[-1e100,1e100],[NaN,3]]){try{crypto.randomInt(...pair)}catch(error){console.log('invalid random bounds')}}
	console.log(crypto.randomInt('0','1'));
	`, map[string]string{"value.txt": "retained", "undefined": "also retained"})
	var out strings.Builder
	options.Output = func(_, text string) { out.WriteString(text) }
	if err := Run(context.Background(), options); err != nil {
		t.Fatal(err)
	}
	if out.String() != "kept contents\nkept object out of text file\nkept unnamed target\nretained also retained\ninvalid random bounds\ninvalid random bounds\ninvalid random bounds\n0\n" {
		t.Fatal(out.String())
	}
}

func TestAppendFileRetainsContentsAndCreatesMissingFiles(t *testing.T) {
	options := script(t, `
	const fs=require('node:fs');
	console.log(typeof fs.appendFileSync('value.txt','α'));
	require('./append.mjs');
	fs.appendFileSync('value.txt','21',{encoding:'hex'});
	try { fs.appendFileSync('value.txt',null); } catch(error) { console.log('kept contents'); }
	fs.appendFileSync('created.txt','');
	console.log(fs.readFileSync('value.txt','utf8'),fs.existsSync('created.txt'));
	`, map[string]string{
		"value.txt":  "start",
		"append.mjs": `import {appendFileSync} from 'node:fs'; appendFileSync(new URL('./value.txt',import.meta.url),Buffer.from('🐶'));`,
	})
	var output strings.Builder
	options.Output = func(_, text string) { output.WriteString(text) }
	if err := Run(context.Background(), options); err != nil {
		t.Fatal(err)
	}
	if output.String() != "undefined\nkept contents\nstartα🐶! true\n" {
		t.Fatal(output.String())
	}
}

type uncertainCallbackError struct{ error }

func (uncertainCallbackError) OutcomeUnknown() bool { return true }

func TestCallbackFilesystemErrorProperties(t *testing.T) {
	options := script(t, `
	try { await prompt('missing.md'); }
	catch(error) { console.log(error.code,error.errno,error.syscall,error.path); }
	`, nil)
	options.Callback = func(context.Context, Call) (any, error) {
		return nil, &os.PathError{Op: "open", Path: "missing.md", Err: syscall.ENOENT}
	}
	var output strings.Builder
	options.Output = func(_, text string) { output.WriteString(text) }
	if err := Run(context.Background(), options); err != nil {
		t.Fatal(err)
	}
	if output.String() != "ENOENT -2 open missing.md\n" {
		t.Fatal(output.String())
	}
}

func TestCallbackErrorsPreserveUncertainOutcomes(t *testing.T) {
	options := script(t, `
	for(const name of ['direct','wrapped','ordinary']) {
	 try { await tool(name); }
	 catch(error) { console.log(name,error.outcomeUnknown===true,Object.hasOwn(error,'outcomeUnknown')); }
	}`, nil)
	options.Callback = func(ctx context.Context, call Call) (any, error) {
		args, err := call.Prepare(ctx)
		if err != nil {
			return nil, err
		}
		unknown := uncertainCallbackError{errors.New("Inspect the accepted result before repeating")}
		switch args.Args[0] {
		case "direct":
			return nil, unknown
		case "wrapped":
			return nil, &os.PathError{Op: "callback", Path: "effect", Err: unknown}
		default:
			return nil, errors.New("Ordinary failure")
		}
	}
	var output strings.Builder
	options.Output = func(_, text string) { output.WriteString(text) }
	if err := Run(context.Background(), options); err != nil {
		t.Fatal(err)
	}
	if output.String() != "direct true true\nwrapped true true\nordinary false false\n" {
		t.Fatal(output.String())
	}
}

func TestScriptFailuresPreserveUncertainOutcomes(t *testing.T) {
	for _, test := range []struct {
		name, source string
		unknown      bool
	}{
		{"callback", `await tool('accepted');`, true},
		{"rethrow", `try { await tool('accepted'); } catch(error) { throw error; }`, true},
		{"ordinary", `throw new Error('ordinary');`, false},
		{"truthy", `throw {message:'ordinary',outcomeUnknown:'true'};`, false},
	} {
		t.Run(test.name, func(t *testing.T) {
			options := script(t, test.source, nil)
			options.Callback = func(context.Context, Call) (any, error) {
				return nil, uncertainCallbackError{errors.New("Inspect accepted work before repeating")}
			}
			err := Run(context.Background(), options)
			var failure *ScriptError
			if !errors.As(err, &failure) || failure.OutcomeUnknown() != test.unknown {
				t.Fatal("lost script outcome classification", err, test.unknown)
			}
		})
	}
}

func TestModuleSpawnErrorPreservesUncertainOutcome(t *testing.T) {
	options := script(t, `
	const {error}=require('node:child_process').spawnSync('/controlled-provider',[]);
	if(error) throw error;
	`, nil)
	options.Module = true
	calls := 0
	options.Spawn = func(context.Context, process.Command) (process.Output, error) {
		calls++
		return process.Output{}, uncertainCallbackError{errors.New("Inspect the accepted provider result")}
	}
	err := Run(context.Background(), options)
	var failure *ScriptError
	if !errors.As(err, &failure) || !failure.OutcomeUnknown() || calls != 1 {
		t.Fatal("lost module process uncertainty", err, calls)
	}
}

func TestCancelledInvocationDoesNotStart(t *testing.T) {
	for name, module := range map[string]bool{"playbook": false, "module": true} {
		t.Run(name, func(t *testing.T) {
			options := script(t, `console.log('started');require('node:fs').writeFileSync('unexpected','started')`, nil)
			options.Module = module
			started := false
			options.Output = func(_, _ string) { started = true }
			ctx, cancel := context.WithCancel(context.Background())
			cancel()
			if err := Run(ctx, options); !errors.Is(err, context.Canceled) {
				t.Fatal(err)
			}
			if _, err := os.Stat(filepath.Join(options.CWD, "unexpected")); started || !errors.Is(err, os.ErrNotExist) {
				t.Fatal("started a cancelled invocation", started, err)
			}
			options.Filename += ".missing"
			if err := Run(ctx, options); !errors.Is(err, context.Canceled) {
				t.Fatal("read a script after invocation was cancelled", err)
			}
		})
	}
}

func TestCancellationInterruptsBusyJSAndDrainsAcceptedCallback(t *testing.T) {
	t.Run("busy", func(t *testing.T) {
		options := script(t, `console.log('ready'); while(true){}`, nil)
		ctx, cancel := context.WithCancel(context.Background())
		defer cancel()
		options.Output = func(_, text string) {
			if text == "ready\n" {
				cancel()
			}
		}
		if err := Run(ctx, options); !errors.Is(err, context.Canceled) {
			t.Fatal(err)
		}
	})
	t.Run("accepted", func(t *testing.T) {
		options := script(t, `tool('accepted'); throw new Error('stop');`, nil)
		entered, release, done := make(chan struct{}), make(chan struct{}), make(chan error, 1)
		settled := false
		options.Callback = func(context.Context, Call) (any, error) {
			close(entered)
			<-release
			settled = true
			return "saved", nil
		}
		go func() { done <- Run(context.Background(), options) }()
		<-entered
		select {
		case err := <-done:
			t.Fatal("released accepted callback early", err)
		default:
		}
		close(release)
		if err := <-done; err == nil || !strings.Contains(err.Error(), "stop") || !settled {
			t.Fatal(err, settled)
		}
	})
}

func TestSpawnRunsJSAndPhysicalChildrenWithoutNode(t *testing.T) {
	options := script(t, `
	const {spawnSync}=require('node:child_process');
	for(const result of [spawnSync(process.execPath,[playbook.dir+'/helper.mjs'],{env:{VALUE:'child'},encoding:'utf8'}),spawnSync('/bin/sh',['-c','printf "%s" "$VALUE"'],{env:{VALUE:'shell'},encoding:'utf8'})]) {
	 if(result.status!==0)throw new Error(JSON.stringify({status:result.status,type:typeof result.status,stderr:result.stderr,error:result.error?.message}));
	 console.log(result.stdout);
	}`, map[string]string{"helper.mjs": `process.stdout.write(process.env.VALUE);process.exit(0);throw new Error('unreachable')`})
	options.Playbook = jsonvalue.New("dir", options.CWD)
	var out strings.Builder
	options.Output = func(_, text string) { out.WriteString(text) }
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	if err := Run(ctx, options); err != nil {
		t.Fatal(err)
	}
	if out.String() != "child\nshell\n" {
		t.Fatal(out.String())
	}
}

func TestJavaScriptChildCaptureIsBoundedAndExitDoesNotInventStderr(t *testing.T) {
	options := script(t, `
	const {spawnSync}=require('node:child_process');
	const large=spawnSync(process.execPath,['large.mjs'],{maxBuffer:64,encoding:'utf8'});
	console.log(large.status,large.error.code,large.signal,large.stdout.length);
	const exited=spawnSync(process.execPath,['exit.mjs'],{encoding:'utf8'});
	console.log(exited.status,JSON.stringify(exited.stderr));
	`, map[string]string{"large.mjs": `process.stdout.write('x'.repeat(1024))`, "exit.mjs": `process.exit(7)`})
	var out strings.Builder
	options.Output = func(_, text string) { out.WriteString(text) }
	if err := Run(context.Background(), options); err != nil {
		t.Fatal(err)
	}
	if out.String() != "null ENOBUFS SIGTERM 64\n7 \"\"\n" {
		t.Fatal(out.String())
	}
}

func TestInterpreterWithoutScriptCannotLaunchAnotherApplicationOwner(t *testing.T) {
	options := script(t, `
	const result=require('node:child_process').spawnSync(process.execPath,[],{encoding:'utf8'});
	console.log(result.status,!!result.error);
	`, nil)
	var out strings.Builder
	options.Output = func(_, text string) { out.WriteString(text) }
	spawns := 0
	options.Spawn = func(context.Context, process.Command) (process.Output, error) { spawns++; return process.Output{}, nil }
	if err := Run(context.Background(), options); err != nil {
		t.Fatal(err)
	}
	if spawns != 0 || out.String() != "null true\n" {
		t.Fatal(spawns, out.String())
	}
}

func TestChildTimeoutAndPhysicalCaptureReturnErrorCodes(t *testing.T) {
	options := script(t, `
	const {spawnSync}=require('node:child_process');
	for(const result of [
	 spawnSync(process.execPath,['busy.mjs'],{timeout:10,encoding:'utf8'}),
	 spawnSync('/bin/sh',['-c','while :; do :; done'],{timeout:10,encoding:'utf8'})
	]) console.log(result.status,result.error?.code);
	const large=spawnSync('/bin/sh',['-c',"printf '%0256d' 0"],{maxBuffer:64,encoding:'utf8'});
	console.log(large.status,large.error?.code,large.stdout.length);
	`, map[string]string{"busy.mjs": `while(true){}`})
	var out strings.Builder
	options.Output = func(_, text string) { out.WriteString(text) }
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	if err := Run(ctx, options); err != nil {
		t.Fatal(err)
	}
	if out.String() != "null ETIMEDOUT\nnull ETIMEDOUT\nnull ENOBUFS 64\n" {
		t.Fatal(out.String())
	}
}

func TestFetchUsesNativeHTTPAndJSONValues(t *testing.T) {
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != "POST" || r.Header.Get("X-Test") != "yes" {
			t.Error(r.Method, r.Header)
		}
		w.Header().Set("Content-Type", "application/json")
		_, _ = w.Write([]byte(`{"value":"\ud800"}`))
	}))
	defer server.Close()
	options := script(t, `
	const response=await fetch(process.env.URL,{method:'POST',headers:{'X-Test':'yes'},body:'data'});
	const value=await response.json();
	console.log(response.ok,response.status,response.bodyUsed,value.value.charCodeAt(0).toString(16));
	try{await response.text()}catch(error){console.log('already consumed')}
	`, nil)
	options.Env["URL"] = server.URL
	var out strings.Builder
	options.Output = func(_, text string) { out.WriteString(text) }
	if err := Run(context.Background(), options); err != nil {
		t.Fatal(err)
	}
	if out.String() != "true 200 true d800\nalready consumed\n" {
		t.Fatal(out.String())
	}
}

import assert from "node:assert/strict"
import { describe, test } from "node:test"

import { createMarkdownStream, renderCode } from "./markdown.js"

const plan = "# Plan\n\nFirst paragraph of the plan.\n\n- one\n- two\n\n```ts\nconst a = 1\n```\n\nClosing words."

describe("markdown links", () => {
  for (const destination of [
    // oxlint-disable-next-line eslint/no-script-url -- boundary: this fixture verifies mixed-case executable links are rejected.
    "JaVaScRiPt:alert(1)",
    "data:text/html,alert(1)",
    "custom:action",
    "java\tscript:alert(1)",
    "\u0001javascript:alert(1)",
    "&#x6A;avascript:alert(1)",
    "javascript&colon;alert(1)",
    "java&Tab;script:alert(1)",
    "&#9;JaVaScRiPt&#58;alert(1)",
    "&#106avascript:alert(1)",
    "http://[invalid",
    "localhost:3000",
    "?page=2",
    "",
  ]) {
    test(`renders ${JSON.stringify(destination)} as an inert formatted label`, () => {
      const step = createMarkdownStream("open").advance(
        `[**Open** *now* \`code\` &amp; <b>](<${destination}> "Title")`,
      )
      assert.equal(step.settledHtml, "")
      assert.equal(step.tailHtml, "<p><strong>Open</strong> <em>now</em> <code>code</code> &amp; &lt;b&gt;</p>\n")
    })
  }

  for (const [destination, attribute] of [
    ["HTTP://example.com/path", "HTTP://example.com/path"],
    ["mailto:person@example.com", "mailto:person@example.com"],
    ["tel:+15551234567", "tel:+15551234567"],
    ["//example.com/path", "//example.com/path"],
    ["#section", "#section"],
    ["https://example.com/?a=1&b=2&amp;c=3", "https://example.com/?a=1&amp;b=2&amp;c=3"],
    ["https&colon;//example.com/&#x61;", "https://example.com/a"],
    ["https://example.com/?q=&quot;&amp;colon;&quot;", "https://example.com/?q=&quot;&amp;colon;&quot;"],
  ]) {
    test(`preserves safe destination ${JSON.stringify(destination)} and label/title formatting`, () => {
      const step = createMarkdownStream("open").advance(
        `[**Open** *now* \`code\` &amp;](<${destination}> 'Title &amp; &quot;quote&quot;')`,
      )
      assert.equal(
        step.tailHtml,
        `<p><a href="${attribute}" target="_blank" rel="noopener noreferrer" title="Title &amp; &quot;quote&quot;"><strong>Open</strong> <em>now</em> <code>code</code> &amp;</a></p>\n`,
      )
    })
  }

  for (const [destination, path, line] of [
    ["../docs/a b%20c", "../docs/a b c"],
    ["out/100%.csv", "out/100%.csv"],
    ["/Users/me/out/page.html", "/Users/me/out/page.html"],
    ["file:///Users/me/a%20b.png", "/Users/me/a b.png"],
    ["file:///C:/out/a.png", "C:/out/a.png"],
    ["file://server/share/a.png", "//server/share/a.png"],
    ["C:\\out\\a.png", "C:\\out\\a.png"],
    ["C:/out/a.png", "C:/out/a.png"],
    ["src/app.ts:12", "src/app.ts", 12],
    ["src/app.ts:12:3", "src/app.ts", 12],
    ["src/app.ts:12-20", "src/app.ts", 12],
    ["src/app.ts#L12", "src/app.ts", 12],
    ["src/app.ts#L12-L20", "src/app.ts", 12],
    ["README.md:5", "README.md", 5],
    ["C:/src/app.ts:12", "C:/src/app.ts", 12],
    ["page.html?tab=2#top", "page.html"],
    // oxlint-disable-next-line eslint/no-script-url -- boundary: a file can have this name, and its link must not run it.
    ["javascript%3Aalert(1)", "javascript:alert(1)"],
    ["./javascript:alert(1)", "./javascript:alert(1)"],
    ['a"onclick=x', "a&quot;onclick=x"],
  ] as const satisfies readonly (readonly [string, string, number?])[]) {
    test(`renders the file ${JSON.stringify(destination)} as a link that the browser cannot follow`, () => {
      assert.equal(
        createMarkdownStream("open").advance(`[**Open**](<${destination}> "Title")`).tailHtml,
        `<p><a role="link" tabindex="0" data-file="${path}"${line === undefined ? "" : ` data-line="${line}"`} title="Title"><strong>Open</strong></a></p>\n`,
      )
    })
  }

  // An editor host answers an address of its own page, so its replies hold what the text names.
  for (const [source, html] of [
    ["[a](out/a%20b.ts)", '<a href="out/a%20b.ts" target="_blank" rel="noopener noreferrer">a</a>'],
    ["[a](/src/app.ts:12)", '<a href="/src/app.ts:12" target="_blank" rel="noopener noreferrer">a</a>'],
    ["[a](?page=2)", '<a href="?page=2" target="_blank" rel="noopener noreferrer">a</a>'],
    ["[a](README.md:5)", "a"],
    ["[a](file:///etc/passwd)", "a"],
    ["[a](<C:\\out\\a.png>)", "a"],
    ['![](/icon.png "Icon") ![Chart](out/chart.png)', '<img src="/icon.png" alt="" title="Icon"> <img src="out/chart.png" alt="Chart">'],
    ["![Mail](mailto:a@example.com) ![x](https://i.example/x.png)", 'Mail <a href="https://i.example/x.png" target="_blank" rel="noopener noreferrer">x</a>'],
  ] as const) {
    test(`leaves ${JSON.stringify(source)} to a host that opens files itself`, () => {
      assert.equal(createMarkdownStream("address").advance(source).tailHtml, `<p>${html}</p>\n`)
    })
  }

  test("shows a file as its plain label where nothing states its directory, and keeps web and anchor links", () => {
    assert.equal(
      createMarkdownStream("label").advance("[**a**](out/a.ts) [b](file:///b.png) ![Chart](out/chart.png) ![](out/c.png) [c](https://example.com/) [d](#d)").tailHtml,
      '<p><strong>a</strong> b Chart image <a href="https://example.com/" target="_blank" rel="noopener noreferrer">c</a> <a href="#d" target="_blank" rel="noopener noreferrer">d</a></p>\n',
    )
  })

  const pull = (kind: string, number: number, title: string, label: string) =>
    new RegExp(`<a class="${kind}" href="https://github\\.com/acme/flywheel/pull/${number}" target="_blank" rel="noopener noreferrer"${title}><svg class="pull-request-mark"[^>]* aria-label="Pull request">.*?</svg>${label}</a>`)

  test("shows a bare pull request address as its name, and marks a link whose text the agent wrote", () => {
    for (const mode of ["open", "label", "address"] as const) {
      const html = createMarkdownStream(mode).advance("https://github.com/acme/flywheel/pull/1612. On [**#1598**](https://github.com/acme/flywheel/pull/1598), `https://github.com/acme/flywheel/pull/7`").tailHtml
      assert.match(html, pull("pull-request whole", 1612, ' title="https://github\\.com/acme/flywheel/pull/1612"', "flywheel #1612"))
      assert.match(html, pull("pull-request whole", 1598, "", "<strong>#1598</strong>"))
      assert.match(html, /<code>https:\/\/github\.com\/acme\/flywheel\/pull\/7<\/code>/)
    }
  })

  const reference = (path: string, place: string, name: string) => {
    const line = place === "" ? "" : ` data-line="${/\d+/.exec(place)?.[0]}"`
    return `<a class="file-reference whole" aria-label="${path}${place}" role="link" tabindex="0" data-file="${path}"${line} title="${path}${place}"><code>${name}${place}</code></a>`
  }

  for (const [source, html] of [
    ["`src/client/connection.ts:218-230`", reference("src/client/connection.ts", ":218-230", "connection.ts")],
    ["`tests/connection.test.ts`", reference("tests/connection.test.ts", "", "connection.test.ts")],
    ["[socket.ts](src/socket.ts:64)", reference("src/socket.ts", ":64", "socket.ts")],
    ["[`src/socket.ts:64`](src/socket.ts:64)", reference("src/socket.ts", ":64", "socket.ts")],
    ["`RELAY_DEBUG` `a<b`", "<code>RELAY_DEBUG</code> <code>a&lt;b</code>"],
    ["[see `src/a.ts`](https://example.com/)", '<a href="https://example.com/" target="_blank" rel="noopener noreferrer">see <code>src/a.ts</code></a>'],
  ] as const) {
    test(`renders ${JSON.stringify(source)} with the name and line of a file, and its path in the title and the accessible name`, () => {
      assert.equal(createMarkdownStream("open").advance(source).tailHtml, `<p>${html}</p>\n`)
    })
  }

  test("leaves a path in code plain where this client does not open it", () => {
    for (const mode of ["label", "address"] as const) assert.equal(createMarkdownStream(mode).advance("`src/a.ts:2`").tailHtml, "<p><code>src/a.ts:2</code></p>\n")
  })

  test("validates reference links and autolinks through the same renderer", () => {
    const source = "[**Reference**][target]\n\n[target]: javascript:alert(1)\n\n<javascript:alert(1)>"
    const step = createMarkdownStream("open").advance(source)
    assert.equal(step.settledHtml + step.tailHtml, "<p><strong>Reference</strong></p>\n<p>javascript:alert(1)</p>\n")
  })

  test("renders an image as a link to its source, so the client loads nothing from the host it names", () => {
    const step = createMarkdownStream("open").advance(
      '![A *chart*](https://tracker.example/chart.png "Weekly") ![](https://tracker.example/b.png) ![Unsafe](javascript:alert(1))',
    )
    assert.equal(
      step.tailHtml,
      '<p><a href="https://tracker.example/chart.png" target="_blank" rel="noopener noreferrer" title="Weekly">A <em>chart</em></a> <a href="https://tracker.example/b.png" target="_blank" rel="noopener noreferrer">https://tracker.example/b.png</a> Unsafe</p>\n',
    )
  })

  test("keeps an image the client holds inline, links an image file, and never prints a rejected address", () => {
    const step = createMarkdownStream("open").advance(
      "![Dot](data:image/gif;base64,R0lGOD) ![](/icon.png \"Icon\") ![Chart](out/chart.png) ![](javascript:alert(1)) ![ ](https://tracker.example/c.png)",
    )
    assert.equal(
      step.tailHtml,
      '<p><img src="data:image/gif;base64,R0lGOD" alt="Dot"> <a class="file-reference whole" aria-label="/icon.png" role="link" tabindex="0" data-file="/icon.png" title="Icon"><code>icon.png</code></a> <a role="link" tabindex="0" data-file="out/chart.png" title="out/chart.png">Chart</a> image <a href="https://tracker.example/c.png" target="_blank" rel="noopener noreferrer">https://tracker.example/c.png</a></p>\n',
    )
  })

  for (const [source, html] of [
    ["[**![b](https://i.example/a.png)**](https://u.example/)", '<a href="https://u.example/" target="_blank" rel="noopener noreferrer"><strong>b</strong></a>'],
    ["[![](https://i.example/a.png)](https://u.example/)", '<a href="https://u.example/" target="_blank" rel="noopener noreferrer">https://u.example/</a>'],
    ["![**b** ![in](https://i.example/i.png) [x](https://y.example/)](https://o.example/)", '<a href="https://o.example/" target="_blank" rel="noopener noreferrer"><strong>b</strong> in x</a>'],
  ] as const) {
    test(`renders ${JSON.stringify(source)} as one link with visible text`, () => {
      assert.equal(createMarkdownStream("open").advance(source).tailHtml, `<p>${html}</p>\n`)
    })
  }

  test("preserves complete and incomplete title entity display without double decoding", () => {
    const step = createMarkdownStream("open").advance('[Label](https://example.com/ "A &copy; &copy &amp;colon; &unknown;")')
    assert.equal(
      step.tailHtml,
      '<p><a href="https://example.com/" target="_blank" rel="noopener noreferrer" title="A \u00a9 &amp;copy &amp;colon; &amp;unknown;">Label</a></p>\n',
    )
  })

  test("applies the same policy when a live block becomes settled", () => {
    const stream = createMarkdownStream("open")
    const source = "[**Unsafe**](javascript:alert(1))"
    assert.equal(stream.advance(source).tailHtml, "<p><strong>Unsafe</strong></p>\n")
    const next = stream.advance(`${source}\n\n[Safe](https://example.com/)`)
    assert.equal(next.settledHtml, "<p><strong>Unsafe</strong></p>\n")
    assert.equal(next.tailHtml, '<p><a href="https://example.com/" target="_blank" rel="noopener noreferrer">Safe</a></p>\n')
  })

  test("keeps raw HTML inert and preserves code rendering", () => {
    const rawHtml = createMarkdownStream("open").advance('<script>alert("x")</script>')
    assert.equal(rawHtml.tailHtml, "&lt;script&gt;alert(&quot;x&quot;)&lt;/script&gt;")
    const code = createMarkdownStream("open").advance('```unknown\n<a href="javascript:alert(1)">\n```')
    assert.equal(code.tailHtml, '<pre class="code"><span class="code-tools"><button type="button" class="code-copy" aria-label="Copy code">Copy</button></span><code>&lt;a href=&quot;javascript:alert(1)&quot;&gt;</code></pre>')
    assert.equal(renderCode('<a href="javascript:alert(1)">'), "&lt;a href=&quot;javascript:alert(1)&quot;&gt;")
  })
})

test("lines that a reply writes one per line stay one per line, and Find still reads their newlines", () => {
  assert.equal(createMarkdownStream("open").advance("1\n2\n3").tailHtml, "<p>1<br>\n2<br>\n3</p>\n")
})

describe("streaming markdown", () => {
  test("renders a complete large code body without clipping copyable text", () => {
    const source = `/*${"x".repeat(81_920 - "/* closing-tail*/".length)} closing-tail*/`
    assert.equal(source.length, 81_920)
    assert.equal(renderCode(source, "ts").replace(/<[^>]+>/g, ""), source)
  })

  test("emits each settled block once until a changed prefix resets the stream", () => {
    const stream = createMarkdownStream("open")
    const first = stream.advance("# Plan\n\nFirst paragraph")
    assert.equal(first.reset, false)
    assert.equal(first.settledHtml, "<h1>Plan</h1>\n")
    assert.equal(first.tailHtml, "<p>First paragraph</p>\n")

    const second = stream.advance("# Plan\n\nFirst paragraph of the plan.")
    assert.equal(second.settledHtml, "")
    assert.equal(second.tailHtml, "<p>First paragraph of the plan.</p>\n")

    const third = stream.advance("# Plan\n\nFirst paragraph of the plan.\n\n- one\n- tw")
    assert.equal(third.settledHtml, "<p>First paragraph of the plan.</p>\n")
    assert.match(third.tailHtml, /<ul>/)

    const replacement = stream.advance("# Two\n\nbody")
    assert.equal(replacement.reset, true)
    assert.equal(replacement.settledHtml, "<h1>Two</h1>\n")
    assert.equal(replacement.tailHtml, "<p>body</p>\n")
  })

  test("settled and tail markup together equal the whole document rendered at once", () => {
    const whole = createMarkdownStream("open").advance(plan)
    const stream = createMarkdownStream("open")
    let settled = ""
    for (let end = 1; end <= plan.length; end += 7) {
      const step = stream.advance(plan.slice(0, end))
      settled = (step.reset ? "" : settled) + step.settledHtml
    }
    const last = stream.advance(plan)
    assert.equal(last.reset, false)
    assert.equal(settled + last.settledHtml + last.tailHtml, whole.settledHtml + whole.tailHtml)
  })

  test("keeps an unterminated fence in the tail", () => {
    const stream = createMarkdownStream("open")
    const step = stream.advance("Intro.\n\n```ts\nconst a = 1\nconst b = 2\n")
    assert.equal(step.settledHtml, "<p>Intro.</p>\n")
    assert.match(step.tailHtml, /<pre class="code">/)
  })

})

test("a code block's language and copy sit in a row above the code, not over its first line", async () => {
  const css = await Bun.file(new URL("../../../../styles/markdown.css", import.meta.url)).text()
  const tools = css.match(/\.code-tools\s*\{([^}]*)\}/s)?.[1]
  assert.ok(tools)
  assert.doesNotMatch(tools, /position:\s*absolute/)
  assert.match(tools, /display:\s*flex;/)
})

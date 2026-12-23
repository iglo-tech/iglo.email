// Copyright (c) 2026 Cloudflare, Inc.
// Licensed under the Apache 2.0 license found in the LICENSE file or at:
//     https://opensource.org/licenses/Apache-2.0
// From cloudflare/agentic-inbox at 48039bb. Modified for iglo.email.

import { Button, cn, Input } from "@cloudflare/kumo";
import {
  ArrowClockwiseIcon,
  ArrowCounterClockwiseIcon,
  LinkSimpleIcon,
  ListBulletsIcon,
  ListNumbersIcon,
  QuotesIcon,
  TextBIcon,
  TextItalicIcon,
  TextStrikethroughIcon,
  TextUnderlineIcon,
} from "@phosphor-icons/react";
import { mergeAttributes, Node } from "@tiptap/core";
import { Selection } from "@tiptap/pm/state";
import type { Editor } from "@tiptap/core";
import { Placeholder } from "@tiptap/extensions";
import { EditorContent, useEditor, useEditorState } from "@tiptap/react";
import StarterKit from "@tiptap/starter-kit";
import { useState } from "react";
import type { ReactNode } from "react";
import { editorHtml } from "@/web/inbox/lib/html";
import { writeAboveSignature } from "@/web/inbox/lib/signature";
import { IconButton } from "@/web/inbox/components/IconButton";

/** Keeps the signature apart from the text, so another sender's can take its place. */
const Signature = Node.create({
  name: "signature",
  group: "block",
  content: "block+",
  defining: true,
  parseHTML: () => [{ tag: "div[data-signature]" }],
  renderHTML: ({ HTMLAttributes }) => [
    "div",
    mergeAttributes(HTMLAttributes, { "data-signature": "" }),
    0,
  ],
});

const CARET_MARGIN = { top: 8, right: 0, bottom: 72, left: 0 };

const LINK_PROTOCOLS = /^(https?|mailto|tel):/i;

const extensions = (placeholder: string) => [
  // Mail programs give paragraphs and quotes their own spacing; these styles keep what was seen here.
  StarterKit.configure({
    paragraph: { HTMLAttributes: { style: "margin:0" } },
    blockquote: {
      HTMLAttributes: { style: "margin:0 0 0 .8ex;border-left:1px solid #ccc;padding-left:1ex" },
    },
    link: {
      openOnClick: false,
      defaultProtocol: "https",
      isAllowedUri: (url) => LINK_PROTOCOLS.test(url),
      HTMLAttributes: { target: null, rel: null, class: null },
    },
  }),
  Placeholder.configure({ placeholder }),
  Signature,
];

/** Mail programs close up an empty paragraph, so an empty line needs something in it. */
export const emailHtml = (editor: Editor) =>
  editor.getHTML().replaceAll(/<p([^>]*)><\/p>/g, "<p$1><br></p>");

interface EditorOptions {
  /** Read once; a new `key` loads another text. */
  readonly html: string;
  readonly label: string;
  readonly placeholder?: string;
  readonly isEditable?: boolean;
  readonly autoFocus?: boolean;
  readonly className?: string;
  readonly onChange: (html: string) => void;
  readonly onFiles?: (files: ReadonlyArray<File>) => void;
}

export function useRichText({
  html,
  label,
  placeholder = "",
  isEditable = true,
  autoFocus = false,
  className,
  onChange,
  onFiles,
}: EditorOptions): Editor {
  const takeFiles = (data: DataTransfer | null): boolean => {
    const files = [...(data?.files ?? [])];
    // Word and Excel put a picture of the copied text beside the text itself.
    if (files.length === 0 || !onFiles || data?.types.includes("text/html")) {
      return false;
    }
    onFiles(files);
    return true;
  };
  return useEditor({
    extensions: extensions(placeholder),
    content: editorHtml(html),
    editable: isEditable,
    // TipTap's own way fails on phones: its first focus adds a last line while it is under way.
    onCreate: ({ editor }) => {
      const { tr } = editor.state;
      editor.view.dispatch(
        tr.setSelection(Selection.atStart(tr.doc)).setMeta("preventUpdate", true),
      );
      if (autoFocus) {
        editor.view.focus();
      }
    },
    editorProps: {
      attributes: {
        role: "textbox",
        "aria-multiline": "true",
        "aria-label": label,
        class: cn("text-[15px] leading-relaxed text-kumo-default", className),
      },
      // The bar with Send lies over the end of a reply, so the caret stays above it.
      scrollThreshold: CARET_MARGIN,
      scrollMargin: CARET_MARGIN,
      transformPastedHTML: editorHtml,
      handleDOMEvents: { click: writeAboveSignature },
      handlePaste: (_, event) => takeFiles(event.clipboardData),
      handleDrop: (_, event) => takeFiles(event.dataTransfer),
    },
    onUpdate: ({ editor }) => onChange(emailHtml(editor)),
  });
}

function LinkField({ editor, onDone }: { readonly editor: Editor; readonly onDone: () => void }) {
  const current: unknown = editor.getAttributes("link").href;
  const [url, setUrl] = useState(typeof current === "string" ? current : "");
  const apply = () => {
    const value = url.trim();
    const chain = editor.chain().focus().extendMarkRange("link");
    if (!value) {
      chain.unsetLink().run();
    } else {
      const href = LINK_PROTOCOLS.test(value)
        ? value
        : value.includes("@") && !value.includes("/")
          ? `mailto:${value}`
          : `https://${value}`;
      if (editor.state.selection.empty && !editor.isActive("link")) {
        chain
          .insertContent({ type: "text", text: value, marks: [{ type: "link", attrs: { href } }] })
          .run();
      } else {
        chain.setLink({ href }).run();
      }
    }
    onDone();
  };
  return (
    <div className="flex min-w-0 flex-1 items-center gap-2 py-1">
      <Input
        autoFocus
        size="sm"
        aria-label="Link address"
        placeholder="example.com"
        className="min-w-0 flex-1 max-md:h-11"
        value={url}
        onChange={(event) => setUrl(event.target.value)}
        onKeyDown={(event) => {
          if (event.key === "Enter") {
            event.preventDefault();
            apply();
          } else if (event.key === "Escape") {
            event.stopPropagation();
            onDone();
            editor.commands.focus();
          }
        }}
      />
      <Button size="sm" className="max-md:h-11" onClick={apply}>
        {url.trim() ? "Set link" : "Remove link"}
      </Button>
    </div>
  );
}

export function FormattingToolbar({
  editor,
  isDisabled = false,
  children,
  className,
}: {
  readonly editor: Editor;
  readonly isDisabled?: boolean;
  readonly children?: ReactNode;
  readonly className?: string;
}) {
  const [isLinking, setLinking] = useState(false);
  const active = useEditorState({
    editor,
    selector: ({ editor: current }) => ({
      bold: current.isActive("bold"),
      italic: current.isActive("italic"),
      underline: current.isActive("underline"),
      strike: current.isActive("strike"),
      bulletList: current.isActive("bulletList"),
      orderedList: current.isActive("orderedList"),
      blockquote: current.isActive("blockquote"),
      link: current.isActive("link"),
      canUndo: current.can().undo(),
      canRedo: current.can().redo(),
    }),
  });
  if (isLinking && !isDisabled) {
    return (
      <div className={cn("flex items-center px-2", className)}>
        <LinkField editor={editor} onDone={() => setLinking(false)} />
      </div>
    );
  }
  const chain = () => editor.chain().focus();
  const tools = [
    { label: "Bold", icon: TextBIcon, on: active.bold, run: () => chain().toggleBold().run() },
    {
      label: "Italic",
      icon: TextItalicIcon,
      on: active.italic,
      run: () => chain().toggleItalic().run(),
    },
    {
      label: "Underline",
      icon: TextUnderlineIcon,
      on: active.underline,
      run: () => chain().toggleUnderline().run(),
    },
    {
      label: "Strikethrough",
      icon: TextStrikethroughIcon,
      on: active.strike,
      run: () => chain().toggleStrike().run(),
    },
    {
      label: "Bullet list",
      icon: ListBulletsIcon,
      on: active.bulletList,
      run: () => chain().toggleBulletList().run(),
    },
    {
      label: "Numbered list",
      icon: ListNumbersIcon,
      on: active.orderedList,
      run: () => chain().toggleOrderedList().run(),
    },
    {
      label: "Quote",
      icon: QuotesIcon,
      on: active.blockquote,
      run: () => chain().toggleBlockquote().run(),
    },
    { label: "Link", icon: LinkSimpleIcon, on: active.link, run: () => setLinking(true) },
  ];
  return (
    <div
      role="toolbar"
      aria-label="Formatting"
      className={cn("no-scrollbar flex items-center gap-0.5 overflow-x-auto px-2", className)}
    >
      {children}
      {tools.map((tool) => (
        <IconButton
          key={tool.label}
          side="top"
          label={tool.label}
          icon={tool.icon}
          isActive={tool.on}
          aria-pressed={tool.on}
          disabled={isDisabled}
          // Keeps the keyboard open and the selection where it is.
          onMouseDown={(event) => event.preventDefault()}
          onClick={tool.run}
        />
      ))}
      <IconButton
        side="top"
        label="Undo"
        icon={ArrowCounterClockwiseIcon}
        disabled={isDisabled || !active.canUndo}
        onClick={() => chain().undo().run()}
      />
      <IconButton
        side="top"
        label="Redo"
        icon={ArrowClockwiseIcon}
        disabled={isDisabled || !active.canRedo}
        onClick={() => chain().redo().run()}
      />
    </div>
  );
}

/** A small editor with its own toolbar, for signatures. */
export function RichTextField(props: EditorOptions) {
  const editor = useRichText({ ...props, className: "min-h-24 px-3 py-2" });
  return (
    <div className="overflow-hidden rounded-lg border border-kumo-line bg-kumo-base focus-within:border-kumo-brand">
      <FormattingToolbar
        editor={editor}
        className="border-b border-kumo-line bg-kumo-recessed py-1"
      />
      <EditorContent editor={editor} />
    </div>
  );
}

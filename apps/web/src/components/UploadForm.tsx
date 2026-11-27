import { useRef, useState, type FormEvent } from 'react';
import { DocType } from '@app/contracts';
import { DOC_TYPE_LABEL } from '../lib/format';
import { useUpload, useUploadVersion } from '../lib/queries';
import { useNotice } from './ui';

export function UploadForm() {
  const upload = useUpload();
  const notice = useNotice();
  const [type, setType] = useState<DocType>('invoice');
  const [title, setTitle] = useState('');
  const [file, setFile] = useState<File | null>(null);
  const fileInput = useRef<HTMLInputElement>(null);

  const submit = (e: FormEvent) => {
    e.preventDefault();
    if (!file) return;
    upload.mutate(
      { type, file, title: title.trim() || undefined },
      {
        onSuccess: () => {
          notice('success', `Uploaded “${title.trim() || file.name}”. Extraction is queued.`);
          setTitle('');
          setFile(null);
          if (fileInput.current) fileInput.current.value = '';
        },
        onError: (err) => notice('error', `Upload failed: ${err.message}`),
      },
    );
  };

  return (
    <form className="upload card" onSubmit={submit}>
      <h2>Upload a document</h2>
      <label>
        Type
        <select value={type} onChange={(e) => setType(e.target.value as DocType)}>
          {DocType.options.map((t) => (
            <option key={t} value={t}>
              {DOC_TYPE_LABEL[t]}
            </option>
          ))}
        </select>
      </label>
      <label>
        Title <span className="muted">(optional)</span>
        <input
          value={title}
          onChange={(e) => setTitle(e.target.value)}
          placeholder="Defaults to the file name"
        />
      </label>
      <label>
        PDF
        <input
          ref={fileInput}
          type="file"
          accept="application/pdf,.pdf"
          onChange={(e) => setFile(e.target.files?.[0] ?? null)}
          required
        />
      </label>
      <button type="submit" className="primary" disabled={!file || upload.isPending}>
        {upload.isPending ? 'Uploading…' : 'Upload'}
      </button>
    </form>
  );
}

/** A compact "upload new version" button that opens the file picker directly. */
export function NewVersionButton({
  documentId,
  label = 'New version',
}: {
  documentId: string;
  label?: string;
}) {
  const input = useRef<HTMLInputElement>(null);
  const upload = useUploadVersion();
  const notice = useNotice();

  const onFile = (file: File | undefined) => {
    if (!file) return;
    upload.mutate(
      { id: documentId, file },
      {
        onSuccess: (r) => {
          if (r.deduplicated)
            notice('info', `That file is identical to version ${r.versionNo}; nothing changed.`);
          else
            notice(
              'success',
              `Version ${r.versionNo} uploaded.` +
                (r.supersededRuns ? ' The older in-progress extraction was stopped.' : ''),
            );
        },
        onError: (err) => notice('error', `Upload failed: ${err.message}`),
        onSettled: () => {
          if (input.current) input.current.value = '';
        },
      },
    );
  };

  return (
    <>
      <input
        ref={input}
        type="file"
        accept="application/pdf,.pdf"
        hidden
        onChange={(e) => onFile(e.target.files?.[0])}
      />
      <button type="button" onClick={() => input.current?.click()} disabled={upload.isPending}>
        {upload.isPending ? 'Uploading…' : label}
      </button>
    </>
  );
}

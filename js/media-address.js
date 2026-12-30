// Opening media from a pasted web address: which pasted text counts as one, and
// what the server says is there. The browser only lets the page read files from
// sites that allow it (cross-origin resource sharing), so refusals are common
// and the messages thrown here are written to be shown to the user.

/** The web address that pasted text consists of, or null if it is anything
    else. 'blob:' addresses count, so that openers can explain them. */
export function addressFromText(text) {
  const trimmed = (text ?? '').trim();
  return /^(https?:\/\/|blob:)\S+$/i.test(trimmed) && URL.canParse(trimmed) ? trimmed : null;
}

function fileNameFromAddress(address) {
  const { pathname, hostname } = new URL(address);
  const lastPart = pathname.split('/').filter(Boolean).pop();
  if (!lastPart) return hostname;
  try { return decodeURIComponent(lastPart); } catch { return lastPart; }
}

/** What is at an address: { name, type, source }, where source is the address
    itself if the server can send the file piece by piece (as the video engine
    needs in order to stream it), and otherwise the whole file, downloaded. */
export async function lookUpAddress(address) {
  // What "Copy Video Address" gives on YouTube and the like.
  if (/^blob:/i.test(address)) {
    throw new Error('This video\'s address only works inside the page it was copied from. '
      + 'Download the video, then open the file.');
  }
  const name = fileNameFromAddress(address);
  let response;
  try {
    // One byte is enough to learn the type and whether pieces can be had.
    response = await fetch(address, { headers: { Range: 'bytes=0-0' } });
  } catch (error) {
    console.error('Address could not be read.', error);
    throw new Error(`Could not open ${name}: its website could not be reached, or does not let other `
      + 'pages read its files. Try downloading it, then open the file.');
  }
  const type = (response.headers.get('Content-Type') ?? '').split(';')[0].trim().toLowerCase();
  if (!response.ok || type === 'text/html') {
    response.body?.cancel();
    throw new Error(response.ok
      ? 'That address is a web page, not a video or image. Copy the address of the video or image itself.'
      : `Could not open ${name}: its website answered with error ${response.status}.`);
  }
  if (response.status === 206) return { name, type, source: address };
  return { name, type, source: new File([await response.blob()], name, { type }) };
}

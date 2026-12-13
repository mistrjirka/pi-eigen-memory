/** SQLite length/substr count Unicode code points, not JavaScript UTF-16 units. */
export function historyTextLength(text:string):number {
  let count=0;
  for(const _point of text)count++;
  return count;
}

/** A bounded prefix that never splits a surrogate pair. */
export function historyTextPrefix(text:string,points:number):string {
  let end=0,count=0;
  for(const point of text){if(count++>=points)break;end+=point.length;}
  return text.slice(0,end);
}

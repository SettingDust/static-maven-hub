export function releaseWarning(message:string){
  const escaped=message.replaceAll('%','%25').replaceAll('\r','%0D').replaceAll('\n','%0A');
  console.warn('::warning::'+escaped);
}

// Fictitious text-layer signing layout only; never a certificate-authenticity fixture.
export function signerBlock(code,at='2026-11-30 12:30',type='Signature'){
 return `Signer Code: ${code}  Signer Name: SYNTHETIC PERSON\nSign Status\nSigned At: ${at}  Sign Expired: later\nSign Type: ${type} Text Signature/ Initial:\nPage No.: 1`;
}
export function signingGapRecord({id='SYN_GAP',ambiguous=false,type='HAB_APPLICATION',secondCode='P2',secondType='Signature',secondAt='2026-11-30 12:30'}={}){
 const text=`Document ID: ${id}\nDocument Code: ${id}\nDocument Information\nSigner's Details\nSigner Information\n${signerBlock('P1')}\nView History\nViewed by synthetic operator\n${ambiguous?'':'Signer Information\n'}${signerBlock(secondCode,secondAt,secondType)}`;
 return {id,fileName:'same-name.pdf',mimeType:'application/pdf',documentType:type,state:'PARSED',sourceHash:'a'.repeat(64),currentSourceHash:'a'.repeat(64),classification:{documentType:type,confidence:1,reason:'Wholly fictitious layout check'},packagePages:[{page:2,text,extractionProvider:'embedded_pdf_text',extractionStatus:'COMPLETE'}]};
}

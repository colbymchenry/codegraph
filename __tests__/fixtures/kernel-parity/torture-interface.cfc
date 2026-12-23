/**
 * An interface.
 */
interface extends="IBase, IOther" displayname="Thing" {
	// get one
	public string function getOne( required numeric id );
	function bodiless();
	any function withBody() { body(); }
}

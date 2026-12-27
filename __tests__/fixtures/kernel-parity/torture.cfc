/**
 * A torture component for the cfscript kernel walker.
 * @author nobody
 */
component extends="coldbox.system.EventHandler" implements="IFoo, IBar ,,IBaz" accessors="true" singleton {

	property name="userDAO" inject="UserDAO";
	property string title;
	// the cache
	property models.Cache cache default="x";
	property /* typed */ numeric count;

	import com.foo.Bar;
	import com.foo.*;
	import "java:java.util.ArrayList";

	variables.count = 0;
	this.name = "x";
	variables.handler = function( evt ) { return onEvent( evt ); };
	var fieldFn = function() { fieldCall(); };
	variables.registry = { save: function( x ) { return persist( x ); }, load( id ) { return fetchIt( id ); } };
	variables.decorated = { @cached load2( id ) { return fetch2( id ); }, @a.b.c( 1 ) other() {} };

	/**
	 * Init it.
	 */
	public UserService function init( required string name, numeric age = 1 ) {
		variables.name = arguments.name;
		var helper = new models.Helper( name );
		var x = createObject( "component", "models.Other" ).init();
		var y = createObject( "java", "java.lang.String" );
		var z = createObject( type = "component", component = "models.Named" );
		var w = createObject( "models.Single" );
		var v = createObject( "component", "#dynamic#.Name" );
		include "views/header.cfm";
		include template="views/attr.cfm";
		include "#dynamicView#";
		cfinclude( template = "views/footer.cfm" );
		cfInclude( "views/first.cfm" );
		cfinclude( template = "#dir#/x.cfm" );
		local.fn = function( a ) { return a + compute( a ); };
		var arrow = ( b ) => b * 2;
		var named = function namedExpr() { namedCall(); };
		super.init();
		getHelper().doThing( 1 ).other();
		userDAO.save( this );
		variables.svc.save();
		ARGUMENTS.svc.load();
		local.thing.run();
		this.x.y();
		variables.a.b.c();
		( new models.Paren() ).go();
		new models.Direct().go();
		( createObject( "component", "models.Created" ) ).go();
		"literal".len();
		[ 1, 2 ].len();
		{ a = 1 }.count();
		obj[ "k" ]();
		( foo )();
		f()();
		new java:java.util.HashMap();
		new Map();
		return this;
	}

	// line doc one
	// line doc two
	private void function doPrivate() output=false {
		for ( var i = 1; i <= 10; i++ ) {
			writeOutput( i );
		}
		try {
			throw( type = "x" );
		} catch ( any e ) {
			rethrow;
		}
		queryExecute( "SELECT * FROM t WHERE id = :id", { id = 1 } );
		arrayEach( items, function( item ) { process( item ); } );
		function innerNamed() { deep(); }
		lock name="x" timeout="1" { locked(); }
		var obj = { m() { inObj(); } };
		return new component { function anon() { anonCall(); } };
	}

	package any function pkg() {}
	remote string function rem() {}
	static function makeOne() { return new UserService(); }
	public static function both() {}
	final private function fin() {}
	function noAccess() { abort; }
	function emoji😀() { smile😀(); }
	function ünïcode( ä ) { café( ä ); }

	static {
		staticInit();
	}

	if ( true ) {
		function conditional() { cond(); }
	}
}
